import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { describeError, Logger } from '../logging/logger.js';
import { JobsRepository } from './jobs.repository.js';

export type JobTypeHealth = {
  type: string;
  /** Waiting now, not counting work scheduled for later. */
  due: number;
  /** How long the oldest due job has waited, in seconds. */
  oldestDueSeconds: number;
  running: number;
  /** Running with an expired lease: a worker stopped, and nobody has taken the job over yet. */
  abandoned: number;
  /** Ended as failed in the last 24 hours: nothing retries these by itself. */
  failedLastDay: number;
};

const dayMs = 86_400_000;
const reportEveryMs = 60_000;
/** A due job older than this means the workers aren't keeping up, or none is running. */
export const lateAfterSeconds = 300;

/**
 * The state of background work, by job type. Every process that runs jobs writes it to the log
 * once a minute as `job_health`: a warning when work is late, abandoned or has failed, so an alert
 * on that one line covers all of it. Counts and type names only.
 */
@Injectable()
export class JobHealth implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly jobsRepository: JobsRepository,
    @Inject(CONFIG) private readonly config: Config,
    private readonly logger: Logger,
  ) {}

  onApplicationBootstrap() {
    if (this.config.jobs.runner) {
      this.timer = setInterval(() => void this.report(), reportEveryMs);
      this.timer.unref();
    }
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  async read(now = new Date()): Promise<JobTypeHealth[]> {
    const { jobs } = this.jobsRepository;
    const count = (match: object, extra: object = {}) =>
      jobs
        .aggregate<{ _id: string; count: number; oldest?: Date }>(
          [{ $match: match }, { $group: { _id: '$type', count: { $sum: 1 }, ...extra } }],
          { maxTimeMS: 5_000 },
        )
        .toArray();
    const [due, running, abandoned, failed] = await Promise.all([
      count({ status: 'pending', nextRunAt: { $lte: now } }, { oldest: { $min: '$nextRunAt' } }),
      count({ status: 'running' }),
      count({ status: 'running', 'lease.until': { $lt: now } }),
      count({ status: 'failed', finishedAt: { $gte: new Date(now.getTime() - dayMs) } }),
    ]);
    const of = (rows: { _id: string; count: number }[], type: string) =>
      rows.find(({ _id }) => _id === type)?.count ?? 0;
    const types = new Set([due, running, failed].flat().map(({ _id }) => _id));
    return [...types].sort().map((type) => {
      const oldest = due.find(({ _id }) => _id === type)?.oldest;
      return {
        type,
        due: of(due, type),
        oldestDueSeconds: oldest ? Math.round((now.getTime() - oldest.getTime()) / 1000) : 0,
        running: of(running, type),
        abandoned: of(abandoned, type),
        failedLastDay: of(failed, type),
      };
    });
  }

  private async report() {
    try {
      const types = await this.read();
      const total = (key: 'due' | 'running' | 'abandoned' | 'failedLastDay') =>
        types.reduce((sum, row) => sum + row[key], 0);
      const oldestDueSeconds = Math.max(0, ...types.map((row) => row.oldestDueSeconds));
      const fields = {
        event: 'job_health',
        due: total('due'),
        oldestDueSeconds,
        running: total('running'),
        abandoned: total('abandoned'),
        failedLastDay: total('failedLastDay'),
        failedTypes: types
          .filter(({ failedLastDay }) => failedLastDay > 0)
          .map(({ type }) => type)
          .join(' '),
      };
      if (oldestDueSeconds > lateAfterSeconds || fields.abandoned > 0 || fields.failedLastDay > 0) {
        this.logger.warn(fields);
      } else {
        this.logger.info(fields);
      }
    } catch (error) {
      this.logger.error({ event: 'job_health_failed', ...describeError(error) });
    }
  }
}
