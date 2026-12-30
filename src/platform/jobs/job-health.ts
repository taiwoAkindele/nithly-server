import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { describeError, Logger } from '../logging/logger.js';
import { type JobProgress, JobsRepository } from './jobs.repository.js';

export type JobTypeHealth = {
  type: string;
  /** Waiting now, not counting work scheduled for later. */
  due: number;
  /** How long the oldest due job has waited, in seconds. */
  oldestDueSeconds: number;
  /** Waiting for a later time, retries included. */
  scheduled: number;
  /** Waiting, now or later, after at least one attempt that failed. */
  retrying: number;
  running: number;
  /** Running under a live lease without saying it got anywhere: the worker is stuck. */
  stalled: number;
  /** Running with an expired lease: a worker stopped, and nobody has taken the job over yet. */
  abandoned: number;
  completedLastDay: number;
  /** Ended as failed in the last 24 hours: nothing retries these by itself. */
  failedLastDay: number;
};
/** What is wrong now. Everything but `failed` means work isn't being done. */
export type JobProblem = 'late' | 'stalled' | 'abandoned' | 'failed';

const dayMs = 86_400_000;
const reportEveryMs = 60_000;
/** Health is asked from outside, so it is worked out at most this often. */
const rememberMs = 15_000;
/** A due job older than this means the workers aren't keeping up, or none is running. */
export const lateAfterSeconds = 300;
/** The runner gives a job up after 15 minutes without progress; past that, the runner is stuck. */
export const stalledAfterMs = 20 * 60_000;
const listed = 100;

const problemsOf = (types: readonly JobTypeHealth[]): JobProblem[] => [
  ...(types.some((row) => row.oldestDueSeconds > lateAfterSeconds) ? (['late'] as const) : []),
  ...(types.some(({ stalled }) => stalled > 0) ? (['stalled'] as const) : []),
  ...(types.some(({ abandoned }) => abandoned > 0) ? (['abandoned'] as const) : []),
  ...(types.some(({ failedLastDay }) => failedLastDay > 0) ? (['failed'] as const) : []),
];

/**
 * The state of background work, by job type. Every process that runs jobs writes it to the log
 * once a minute as `job_health`: a warning when work is late, stuck, abandoned or has failed, so
 * an alert on that one line covers all of it. Counts and type names only.
 */
@Injectable()
export class JobHealth implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | undefined;
  private remembered: { at: number; problems: Promise<JobProblem[]> } | undefined;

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
    const lastDay = { finishedAt: { $gte: new Date(now.getTime() - dayMs) } };
    // Jobs a server from before this claimed have neither time: it last wrote them on claiming.
    const heard = { $ifNull: ['$progress.at', { $ifNull: ['$startedAt', '$updatedAt'] }] };
    const [due, scheduled, retrying, running, stalled, abandoned, completed, failed] =
      await Promise.all([
        count({ status: 'pending', nextRunAt: { $lte: now } }, { oldest: { $min: '$nextRunAt' } }),
        count({ status: 'pending', nextRunAt: { $gt: now } }),
        count({ status: 'pending', attempts: { $gt: 0 } }),
        count({ status: 'running' }),
        count({
          status: 'running',
          'lease.until': { $gte: now },
          $expr: { $lt: [heard, new Date(now.getTime() - stalledAfterMs)] },
        }),
        count({ status: 'running', 'lease.until': { $lt: now } }),
        count({ status: 'succeeded', ...lastDay }),
        count({ status: 'failed', ...lastDay }),
      ]);
    const of = (rows: { _id: string; count: number }[], type: string) =>
      rows.find(({ _id }) => _id === type)?.count ?? 0;
    const types = new Set(
      [due, scheduled, running, completed, failed].flat().map(({ _id }) => _id),
    );
    return [...types].sort().map((type) => {
      const oldest = due.find(({ _id }) => _id === type)?.oldest;
      return {
        type,
        due: of(due, type),
        oldestDueSeconds: oldest ? Math.round((now.getTime() - oldest.getTime()) / 1000) : 0,
        scheduled: of(scheduled, type),
        retrying: of(retrying, type),
        running: of(running, type),
        stalled: of(stalled, type),
        abandoned: of(abandoned, type),
        completedLastDay: of(completed, type),
        failedLastDay: of(failed, type),
      };
    });
  }

  /** What is wrong now, for a health check: remembered briefly, so asking often costs nothing. */
  problems(now = Date.now()) {
    if (!this.remembered || now - this.remembered.at >= rememberMs) {
      const problems = this.read().then(problemsOf);
      this.remembered = { at: now, problems };
      problems.catch(() => {
        this.remembered = undefined;
      });
    }
    return this.remembered.problems;
  }

  /** For support: what is running and how far it is, and why work failed. No keys or payloads. */
  async details(type?: string) {
    const only = type ? { type } : {};
    const fields = { type: 1, orgId: 1, attempts: 1, maxAttempts: 1, lastReason: 1, lastError: 1 };
    const [running, retrying, failed] = await Promise.all([
      this.jobsRepository.jobs
        .find(
          { status: 'running', ...only },
          { projection: { ...fields, startedAt: 1, progress: 1 }, limit: listed },
        )
        .toArray(),
      this.jobsRepository.jobs
        .find(
          { status: 'pending', attempts: { $gt: 0 }, ...only },
          { projection: { ...fields, nextRunAt: 1 }, sort: { nextRunAt: 1 }, limit: listed },
        )
        .toArray(),
      this.jobsRepository.jobs
        .find(
          { status: 'failed', ...only },
          { projection: { ...fields, finishedAt: 1 }, sort: { finishedAt: -1 }, limit: listed },
        )
        .toArray(),
    ]);
    const described = <Row extends { _id: string }>({ _id, ...row }: Row) => ({ id: _id, ...row });
    return {
      running: running.map(described),
      retrying: retrying.map(described),
      failed: failed.map(described),
    };
  }

  private async report() {
    try {
      const types = await this.read();
      const total = (key: Exclude<keyof JobTypeHealth, 'type' | 'oldestDueSeconds'>) =>
        types.reduce((sum, row) => sum + row[key], 0);
      const problems = problemsOf(types);
      const fields = {
        event: 'job_health',
        due: total('due'),
        oldestDueSeconds: Math.max(0, ...types.map((row) => row.oldestDueSeconds)),
        scheduled: total('scheduled'),
        retrying: total('retrying'),
        running: total('running'),
        stalled: total('stalled'),
        abandoned: total('abandoned'),
        completedLastDay: total('completedLastDay'),
        failedLastDay: total('failedLastDay'),
        failedTypes: types.flatMap((row) => (row.failedLastDay > 0 ? [row.type] : [])),
        problems,
      };
      if (problems.length > 0) {
        this.logger.warn(fields);
      } else {
        this.logger.info(fields);
      }
      await this.reportProgress();
    } catch (error) {
      this.logger.error({ event: 'job_health_failed', ...describeError(error) });
    }
  }

  /** One line for each long job, so how far it is can be followed from the log. */
  private async reportProgress() {
    const long = await this.jobsRepository.jobs
      .find(
        { status: 'running', progress: { $exists: true } },
        { projection: { type: 1, progress: 1 }, limit: listed, maxTimeMS: 5_000 },
      )
      .toArray();
    for (const { _id, type, progress } of long) {
      const { done, total }: Partial<JobProgress> = progress ?? {};
      this.logger.info({
        event: 'job_progress',
        jobType: type,
        jobId: _id,
        ...(done !== undefined && { done }),
        ...(total !== undefined && { total }),
      });
    }
  }
}
