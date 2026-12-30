import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleInit } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { type Config, CONFIG } from '../../config/config.js';
import { Database } from '../../database/database.js';
import { crossTenant, systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { Erasure } from '../../platform/erasure/erasure.js';
import { type JobContext, JobQueue } from '../../platform/jobs/job-queue.js';
import { JobRunner } from '../../platform/jobs/job-runner.js';
import { Logger } from '../../platform/logging/logger.js';
import { CustomerEmail } from '../messaging/index.js';
import { ResponseRecords } from '../submissions/index.js';
import { AutomationRepository, type StoredRun } from './automation.repository.js';
import { Definitions } from './definitions.js';
import { actionJobKey, Engine, followJob } from './engine.js';

export const sweepJob = 'automation.sweep';
const hourMs = 3_600_000;
const batch = 200;
/** How far back it looks for responses an older server took in, and how many in one hour. */
const missedWithinMs = 3 * 24 * hourMs;
const missedPerForm = 1_000;
/** A response's own event is normally followed within seconds: this leaves it time. */
const settlingMs = 5 * 60_000;
/** A run waiting this long since anything happened to it is looked at. */
const quietMs = hourMs;

const hourOf = (at: Date) => Math.floor(at.getTime() / hourMs);
export const sweepKey = (at: Date) => `${sweepJob}:${new Date(hourOf(at) * hourMs).toISOString()}`;

/**
 * Run IDs are spread evenly, so their first two characters split them into 256 equal parts. Two
 * parts are checked each hour, which covers every run in under six days without ever reading
 * them all at once.
 */
export const partsFor = (at: Date) => {
  const first = (hourOf(at) * 2) % 256;
  return [first, first + 1].map((part) => part.toString(16).padStart(2, '0'));
};

/** Whether every response ran what it should have, and nothing outlives the response it is about. */
@Injectable()
export class AutomationUpkeep implements OnModuleInit, OnApplicationBootstrap {
  constructor(
    private readonly repository: AutomationRepository,
    private readonly definitions: Definitions,
    private readonly engine: Engine,
    private readonly responses: ResponseRecords,
    private readonly email: CustomerEmail,
    private readonly erasure: Erasure,
    private readonly db: Database,
    private readonly jobs: JobQueue,
    private readonly runner: JobRunner,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    this.runner.register(sweepJob, (_job, context) => this.run(context));
    this.erasure.register({
      name: 'automation',
      collections: ['workflow_runs'],
      eraseResponses: (session, scope, submissionIds, { reason }) =>
        this.erase(session, scope, submissionIds, reason),
    });
    // Triggers and actions register as they are made, so by now all of them are known.
    this.engine.start();
  }

  private async erase(
    session: ClientSession,
    scope: WorkspaceScope,
    submissionIds: string[],
    reason: string,
  ) {
    const about = { subjectId: { $in: submissionIds } };
    const runs = await this.repository.runs(scope).find(about, { session }).toArray();
    for (const run of runs) {
      for (const { id, type } of run.actions) {
        const definition = this.definitions.action(type);
        if (definition) {
          await this.jobs.cancel(session, actionJobKey(definition, run._id, id), reason);
        }
      }
    }
    await this.repository.runs(scope).deleteMany(about, { session });
  }

  /** Emails still to be settled about what happened before a time, for a restored database. */
  async emailsWaiting(before: Date) {
    return this.repository.runs(crossTenant('support_tool')).countDocuments(
      {
        status: 'waiting',
        occurredAt: { $lte: before },
        actions: {
          $elemMatch: { type: 'email.confirmation', status: { $in: ['waiting', 'running'] } },
        },
      },
      { limit: 10_000 },
    );
  }

  /** Workflows that are on and send email, for a restored database: some may have been off. */
  async emailWorkflowsOn() {
    const on = await this.repository
      .workflows(crossTenant('support_tool'))
      .find(
        { status: 'active', 'exclusiveKeys.0': { $exists: true } },
        { projection: { orgId: 1, updatedAt: 1 }, sort: { orgId: 1 }, limit: 1_000 },
      )
      .toArray();
    return on.map(({ _id, orgId, updatedAt }) => ({ orgId, workflowId: _id, changed: updatedAt }));
  }

  async onApplicationBootstrap() {
    if (this.config.jobs.runner) {
      await this.schedule(new Date());
    }
  }

  /** Queues the check for the hour that `at` falls in; its key keeps it to one run. */
  schedule(at: Date) {
    return this.jobs.enqueue(undefined, {
      key: sweepKey(at),
      type: sweepJob,
      payload: {},
      runAt: at,
      maxAttempts: 3,
    });
  }

  private async run({ signal, progress }: JobContext) {
    const now = new Date();
    // The next hour is queued first, so one failed run doesn't end the schedule.
    await this.schedule(new Date((hourOf(now) + 1) * hourMs));
    const missed = await this.followMissed({ now, signal, progress });
    const recovered = await this.recoverStuck({ now, signal, progress });
    const orphans = await this.removeOrphans({ parts: partsFor(now), signal, progress });
    for (const [event, count] of [
      ['automation_missed', missed],
      ['automation_recovered', recovered],
      ['automation_orphans', orphans],
    ] as const) {
      if (count > 0) {
        this.logger.info({ event, count });
      }
    }
  }

  /**
   * Responses an older server took in while workflows were on, during a deployment or after a
   * rollback: it doesn't know the event needs following, so they are followed now.
   */
  async followMissed({
    now = new Date(),
    orgId,
    signal,
    progress,
  }: { now?: Date; orgId?: string } & Partial<JobContext> = {}) {
    const since = new Date(now.getTime() - missedWithinMs);
    const until = new Date(now.getTime() - settlingMs);
    const activations = this.repository.activations(crossTenant('automation_reconcile')).find({
      from: { $lt: until },
      $or: [{ to: { $exists: false } }, { to: { $gt: since } }],
      ...(orgId && { orgId }),
    });
    let count = 0;
    for await (const { orgId: own, triggerKey, from, to } of activations) {
      if (signal?.aborted) {
        break;
      }
      const formId = triggerKey.slice(triggerKey.indexOf(':') + 1);
      const missed = await this.responses.withoutAutomation(
        systemScope(own, 'job'),
        formId,
        from > since ? from : since,
        to && to < until ? to : until,
        missedPerForm,
      );
      for (const submissionId of missed) {
        const { created } = await this.jobs.enqueue(undefined, {
          key: `${followJob}:${submissionId}:missed`,
          type: followJob,
          orgId: own,
          payload: { submissionId },
          maxAttempts: 10,
        });
        count += created ? 1 : 0;
      }
      progress?.(count);
    }
    return count;
  }

  /** Runs whose jobs ended without saying what became of them. */
  async recoverStuck({
    now = new Date(),
    orgId,
    signal,
    progress,
  }: { now?: Date; orgId?: string } & Partial<JobContext> = {}) {
    const quiet = this.repository.runs(crossTenant('automation_reconcile')).find(
      {
        status: 'waiting',
        updatedAt: { $lt: new Date(now.getTime() - quietMs) },
        ...(orgId && { orgId }),
      },
      { sort: { updatedAt: 1 }, limit: 5_000 },
    );
    let count = 0;
    for await (const run of quiet) {
      if (signal?.aborted) {
        break;
      }
      count += (await this.engine.recover(systemScope(run.orgId, 'job'), run)) ? 1 : 0;
      progress?.(count);
    }
    return count;
  }

  /** What an older server left behind when it erased a response: it doesn't know there are runs. */
  async removeOrphans({
    parts,
    signal,
    progress,
  }: { parts: readonly string[] } & Partial<JobContext>) {
    const across = crossTenant('automation_reconcile');
    let count = 0;
    for (const part of parts) {
      let after = part;
      while (!signal?.aborted) {
        const runs: Pick<StoredRun, '_id' | 'orgId' | 'subjectId'>[] = await this.repository
          .runs(across)
          .find(
            { _id: { $gt: after, $lt: `${part}~` } },
            { projection: { orgId: 1, subjectId: 1 }, sort: { _id: 1 }, limit: batch },
          )
          .toArray();
        const existing = await this.responses.existing(
          across,
          runs.map(({ subjectId }) => subjectId),
        );
        for (const { orgId, subjectId } of runs.filter((run) => !existing.has(run.subjectId))) {
          const scope = systemScope(orgId, 'job');
          await this.db.transaction(async (session) => {
            await this.erase(session, scope, [subjectId], 'response_deleted');
            await this.email.erase(session, scope, [subjectId]);
          });
          count += 1;
        }
        progress?.(count);
        after = runs.at(-1)?._id ?? '';
        if (runs.length < batch) {
          break;
        }
      }
    }
    return count;
  }
}
