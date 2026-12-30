import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleInit } from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { Database } from '../../database/database.js';
import { crossTenant, systemScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { type JobContext, JobQueue } from '../../platform/jobs/job-queue.js';
import { JobRunner } from '../../platform/jobs/job-runner.js';
import { PersonalData } from '../personal-data/personal-data.service.js';
import { type Submission, SubmissionsRepository } from '../submissions/submissions.repository.js';

export const retentionJobType = 'retention.sweep';
/** Responses erased per transaction, and the most transactions one run makes. */
export const retentionBatch = 500;
const batchesPerRun = 20;
const hourMs = 3_600_000;

/** One job per hour: finished jobs keep their keys, so each hour has its own. */
export const retentionJobKey = (at: Date) =>
  `retention-sweep:${new Date(Math.floor(at.getTime() / hourMs) * hourMs).toISOString()}`;

/**
 * Deletes responses whose retention has run out, every hour. A restricted response is held,
 * whatever its date, until the restriction is lifted. Deletion is the same as a person's
 * request: nothing personal is left, and conversions stay counted.
 */
@Injectable()
export class RetentionSweep implements OnModuleInit, OnApplicationBootstrap {
  constructor(
    private readonly submissionsRepository: SubmissionsRepository,
    private readonly db: Database,
    private readonly audit: AuditService,
    private readonly jobs: JobQueue,
    private readonly runner: JobRunner,
    private readonly personal: PersonalData,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    this.runner.register(retentionJobType, (_job, context) => this.run(context));
  }

  async onApplicationBootstrap() {
    // Every server schedules the current hour; the job's unique key keeps it to one run.
    if (this.config.jobs.runner) {
      await this.schedule(new Date());
    }
  }

  /** Queues the sweep for the hour that `at` falls in. */
  schedule(at: Date) {
    return this.jobs.enqueue(undefined, {
      key: retentionJobKey(at),
      type: retentionJobType,
      payload: {},
      runAt: at,
      maxAttempts: 3,
    });
  }

  private async run(context: JobContext) {
    // The next hour is queued first, so one failed run doesn't end the schedule.
    const now = new Date();
    await this.schedule(new Date(Math.floor(now.getTime() / hourMs) * hourMs + hourMs));
    await this.sweep(now, { signal: context.signal, progress: context.progress });
  }

  /**
   * Erases what expired by `now`, in bounded batches. Tests pass a workspace, so they only touch
   * their own synthetic data in a shared database.
   */
  async sweep(
    now: Date,
    { orgId, signal, progress }: { orgId?: string } & Partial<JobContext> = {},
  ) {
    let erased = 0;
    for (let batch = 0; batch < batchesPerRun && !signal?.aborted; batch += 1) {
      const count = await this.db.transaction(async (session) => {
        // Read inside the transaction: a response restricted or deleted meanwhile conflicts
        // with this one, which then runs again without it.
        const expired = await this.submissionsRepository
          .submissions(crossTenant('retention_sweep'))
          .find(
            {
              ...(orgId && { orgId }),
              retainUntil: { $lte: now },
              restrictedAt: { $exists: false },
            },
            {
              session,
              projection: { _id: 1, orgId: 1 },
              sort: { retainUntil: 1 },
              limit: retentionBatch,
            },
          )
          .toArray();
        // Each workspace's responses are erased under that workspace's own scope.
        for (const [workspace, ids] of groupBy(expired)) {
          await this.personal.erase(
            session,
            systemScope(workspace, 'job'),
            ids,
            now,
            'retention_expired',
          );
          await this.audit.record(session, {
            scope: 'workspace',
            orgId: workspace,
            actorUserId: 'retention',
            action: 'submissions.expired',
            resource: { type: 'workspace', id: workspace },
            requestId: retentionJobKey(now),
            details: { responses: ids.length },
          });
        }
        return expired.length;
      });
      erased += count;
      progress?.(erased);
      if (count < retentionBatch) {
        break;
      }
    }
    return { erased };
  }
}

const groupBy = (rows: Pick<Submission, '_id' | 'orgId'>[]) => {
  const groups = new Map<string, string[]>();
  for (const { _id, orgId } of rows) {
    groups.set(orgId, [...(groups.get(orgId) ?? []), _id]);
  }
  return groups;
};
