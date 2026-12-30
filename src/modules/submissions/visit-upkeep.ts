import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleInit } from '@nestjs/common';
import { queryLimit } from '../../common/query-limit.js';
import { type Config, CONFIG } from '../../config/config.js';
import { Database } from '../../database/database.js';
import { crossTenant, systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { type JobContext, JobQueue } from '../../platform/jobs/job-queue.js';
import { JobRunner } from '../../platform/jobs/job-runner.js';
import { Logger } from '../../platform/logging/logger.js';
import { VisitAvailability, VisitOutcomes } from '../analytics/index.js';
import { SubmissionsRepository } from './submissions.repository.js';

export const visitUpkeepJob = 'conversions.visits';
const hourMs = 3_600_000;
const batch = 200;
const batchesPerRun = 50;
/** An erased response's conversion keeps its time to the quarter hour it was in. */
const quarterHourMs = 15 * 60_000;

const hourOf = (at: Date) => new Date(Math.floor(at.getTime() / hourMs) * hourMs);
export const visitUpkeepKey = (at: Date) => `${visitUpkeepJob}:${hourOf(at).toISOString()}`;

const fromVisit = { 'attribution.converting.basis': 'session' as const };
/** A conversion and its visit say different things: a server that doesn't link them reviewed it. */
const unsettled = {
  $or: [
    { visitOutcome: 'counted' as const, status: 'voided' as const },
    { visitOutcome: 'uncounted' as const, status: 'counted' as const },
  ],
};

/**
 * Keeps visits right where servers from before responses were linked to them still run, during a
 * deployment or after a rollback. It tells analytics from when visits can be relied on, and
 * every hour carries over reviews those servers made. It only ever uses links that exist: a
 * response without one stays unlinked, and its time stays out of conversion rates.
 */
@Injectable()
export class VisitUpkeep implements OnModuleInit, OnApplicationBootstrap {
  constructor(
    private readonly repository: SubmissionsRepository,
    private readonly outcomes: VisitOutcomes,
    private readonly availability: VisitAvailability,
    private readonly db: Database,
    private readonly jobs: JobQueue,
    private readonly runner: JobRunner,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    this.availability.registerEvidence({
      lastUnlinked: (scope) => this.lastUnlinked(scope),
      unsettled: async (scope) =>
        (await this.repository
          .conversions(scope)
          .findOne(unsettled, { projection: { _id: 1 }, ...queryLimit })) !== null,
    });
    this.runner.register(visitUpkeepJob, (_job, context) => this.run(context));
  }

  async onApplicationBootstrap() {
    if (this.config.jobs.runner) {
      await this.schedule(new Date());
    }
  }

  /** Queues the check for the hour that `at` falls in; its key keeps it to one run. */
  schedule(at: Date) {
    return this.jobs.enqueue(undefined, {
      key: visitUpkeepKey(at),
      type: visitUpkeepJob,
      payload: {},
      runAt: at,
      maxAttempts: 3,
    });
  }

  private async lastUnlinked(scope: WorkspaceScope) {
    const latest = await this.repository.conversions(scope).findOne(
      { ...fromVisit, visitOutcome: { $exists: false } },
      {
        projection: { occurredAt: 1, responseDeletedAt: 1 },
        sort: { occurredAt: -1 },
        ...queryLimit,
      },
    );
    return (
      latest &&
      new Date(latest.occurredAt.getTime() + (latest.responseDeletedAt ? quarterHourMs : 0))
    );
  }

  private async run({ signal, progress }: JobContext) {
    const now = new Date();
    // The next hour is queued first, so one failed run doesn't end the schedule.
    await this.schedule(new Date(hourOf(now).getTime() + hourMs));
    const count = await this.reconcile({ signal, progress });
    if (count > 0) {
      this.logger.info({ event: 'visits_reconciled', count });
    }
  }

  /** Carries reviews over to their visits. Running it again changes nothing. Tests pass a workspace. */
  async reconcile({ orgId, signal, progress }: { orgId?: string } & Partial<JobContext> = {}) {
    const own = orgId ? { orgId } : {};
    const across = crossTenant('visits_reconcile');
    let done = 0;
    for (let run = 0; run < batchesPerRun && !signal?.aborted; run += 1) {
      const rows = await this.repository
        .conversions(across)
        .find({ ...unsettled, ...own }, { projection: { orgId: 1, submissionId: 1 }, limit: batch })
        .toArray();
      for (const row of rows) {
        done += (await this.carryOver(systemScope(row.orgId, 'job'), row.submissionId)) ? 1 : 0;
      }
      progress?.(done);
      if (rows.length < batch) {
        break;
      }
    }
    // Spam on arrival has a link but no conversion; such a server may have made one since.
    let after = '';
    while (!signal?.aborted) {
      const links = await this.outcomes.uncounted(across, after, batch);
      const counted = await this.repository
        .conversions(across)
        .find(
          {
            submissionId: { $in: links.map(({ _id }) => _id) },
            status: 'counted',
            visitOutcome: { $exists: false },
            ...own,
          },
          { projection: { orgId: 1, submissionId: 1 } },
        )
        .toArray();
      for (const row of counted) {
        done += (await this.carryOver(systemScope(row.orgId, 'job'), row.submissionId)) ? 1 : 0;
      }
      progress?.(done);
      after = links.at(-1)?._id ?? '';
      if (links.length < batch) {
        break;
      }
    }
    return done;
  }

  private carryOver(scope: WorkspaceScope, submissionId: string) {
    return this.db.transaction(async (session) => {
      const conversions = this.repository.conversions(scope);
      const conversion = await conversions.findOne({ submissionId }, { session });
      if (!conversion) {
        return false;
      }
      const counted = conversion.status === 'counted';
      const wanted = counted ? 'counted' : 'uncounted';
      if (conversion.visitOutcome === wanted) {
        return false;
      }
      if (await this.outcomes.settle(scope, submissionId, counted, session)) {
        await conversions.updateOne(
          { submissionId, status: conversion.status },
          { $set: { visitOutcome: wanted } },
          { session },
        );
        return true;
      }
      // The visit is gone, or only the response is. Then the visit may still count it, and
      // nobody can find it: said by leaving the outcome out, as for a server that links nothing.
      const response = await this.repository
        .submissions(scope)
        .findOne({ _id: submissionId }, { session, projection: { _id: 1 } });
      await conversions.updateOne(
        { submissionId, status: conversion.status },
        response ? { $set: { visitOutcome: 'none' } } : { $unset: { visitOutcome: true } },
        { session },
      );
      return true;
    });
  }
}
