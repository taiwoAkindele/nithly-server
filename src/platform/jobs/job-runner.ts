import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { describeError, Logger } from '../logging/logger.js';
import { Continuity } from '../safety/continuity.js';
import { GiveUp, type JobHandler, Postpone, purgeDate, RetryLater } from './job-queue.js';
import {
  type Job,
  type JobAttemptOutcome,
  type JobProgress,
  JobsRepository,
} from './jobs.repository.js';

/** How one type of job is run, where the runner's defaults don't suit it. */
export type JobPolicy = {
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /**
   * The part of this process's slots it may use at once, from 0 to 1, and always at least one
   * slot. For work that waits on someone else (an email service), so a slow one can't hold up
   * everything else.
   */
  share?: number;
};

/** Narrows which jobs `runOnce` may claim. */
export type JobScope = { types?: readonly string[]; keys?: readonly string[] };

type Outcome =
  | { kind: 'succeeded' }
  | { kind: 'cancelled'; reason: string }
  | { kind: 'retry'; reason: string; delayMs?: number; error?: ErrorKind }
  | { kind: 'postponed'; reason: string; delayMs: number }
  | { kind: 'failed'; reason: string };

/** What kind of error it was: its class and code. Never its message, which may hold data. */
type ErrorKind = { errorClass?: string; errorCode?: string | number };
const kindOf = (error: unknown): ErrorKind => {
  const { errorClass, errorCode } = describeError(error);
  return {
    ...(errorClass !== undefined && { errorClass }),
    ...(errorCode !== undefined && { errorCode }),
  };
};
/** The same as one short code to store, or nothing if it doesn't look like one. */
const errorText = ({ errorClass, errorCode }: ErrorKind = {}) => {
  const text = [errorClass, errorCode].filter((part) => part !== undefined).join(':');
  return /^[A-Za-z0-9_$.:-]{1,100}$/.test(text) ? text : undefined;
};

/** A job that said nothing for too long. Its worker's slot is freed and it is tried again. */
class Stuck extends Error {}

/**
 * Runs queued jobs in this process. Several runners, in this process or others, can share one
 * database: a job is claimed atomically with a lease, and only the lease holder can finish it.
 * A worker that stops (crash, deploy) loses its lease when it expires and the job is retried.
 * Delivery is at least once; handlers make repeated work harmless, e.g. with provider
 * idempotency keys.
 */
@Injectable()
export class JobRunner implements OnApplicationBootstrap, OnModuleDestroy {
  readonly options: {
    pollMs: number;
    leaseMs: number;
    concurrency: number;
    backoffBaseMs: number;
    backoffMaxMs: number;
    shutdownMs: number;
    /** A job that makes no progress for this long is taken to be stuck. */
    stuckMs: number;
  };
  private readonly handlers = new Map<string, { handler: JobHandler; policy: JobPolicy }>();
  private readonly running = new Set<Promise<void>>();
  /** How many of each type run here now, for types with a share. */
  private readonly busy = new Map<string, number>();
  private readonly controllers = new Set<AbortController>();
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;
  /** One claim loop at a time fills the free slots. */
  private filling = false;
  /** Counts calls to `stop`, so a claim that was in flight when one began can be handed back. */
  private stops = 0;

  constructor(
    private readonly jobsRepository: JobsRepository,
    @Inject(CONFIG) private readonly config: Config,
    private readonly logger: Logger,
    private readonly continuity: Continuity,
  ) {
    this.options = {
      pollMs: config.jobs.pollMs,
      leaseMs: 60_000,
      concurrency: config.jobs.concurrency,
      backoffBaseMs: 30_000,
      backoffMaxMs: 60 * 60 * 1000,
      shutdownMs: 10_000,
      stuckMs: 15 * 60_000,
    };
  }

  register(type: string, handler: JobHandler, policy: JobPolicy = {}) {
    this.handlers.set(type, { handler, policy });
  }

  /** Whether another job of this type may start here now. */
  private hasRoom(type: string, { share }: JobPolicy) {
    const slots =
      share === undefined ? Infinity : Math.max(1, Math.floor(this.options.concurrency * share));
    return (this.busy.get(type) ?? 0) < slots;
  }

  onApplicationBootstrap() {
    if (this.config.jobs.runner) {
      this.start();
    }
  }

  start() {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.schedule(0);
  }

  /** Stops claiming work, waits briefly for jobs in progress, then aborts what remains. */
  async stop() {
    this.stopped = true;
    this.stops += 1;
    clearTimeout(this.timer);
    const finished = Promise.allSettled([...this.running]);
    const deadline = new Promise((resolve) => setTimeout(resolve, this.options.shutdownMs).unref());
    await Promise.race([finished, deadline]);
    for (const controller of this.controllers) {
      controller.abort();
    }
    await finished;
  }

  async onModuleDestroy() {
    await this.stop();
  }

  /**
   * Claims and runs whatever is due now, up to the concurrency limit. Tests call it too, with a
   * scope, so they run only their own jobs in a database other tests share.
   */
  async runOnce(scope: JobScope = {}) {
    const stops = this.stops;
    const work: Promise<void>[] = [];
    while (work.length < this.options.concurrency) {
      const claimed = await this.claim(scope);
      if (!claimed) {
        break;
      }
      // A stop began during the claim and has already collected the work to wait for and abort:
      // starting this job now would leave it running, unaborted, after the stop.
      if (this.stops !== stops) {
        await this.release(claimed.job, claimed.token);
        break;
      }
      work.push(this.track(claimed.job, claimed.token));
    }
    await Promise.all(work);
    return work.length;
  }

  private track(job: Job, token: string) {
    this.busy.set(job.type, (this.busy.get(job.type) ?? 0) + 1);
    const task = this.execute(job, token).finally(() => {
      this.busy.set(job.type, (this.busy.get(job.type) ?? 1) - 1);
      this.running.delete(task);
    });
    this.running.add(task);
    return task;
  }

  /**
   * Claims due jobs until every slot is busy or nothing is due. Each slot takes its next job as
   * soon as it is free, so a backlog runs without waiting for the poll, and one slow job (an
   * email provider that doesn't answer) holds one slot, not all of them.
   */
  private async fill() {
    if (this.filling) {
      return;
    }
    this.filling = true;
    const { stops } = this;
    try {
      while (!this.stopped && this.running.size < this.options.concurrency) {
        const claimed = await this.claim({});
        if (!claimed) {
          break;
        }
        if (this.stops !== stops) {
          await this.release(claimed.job, claimed.token);
          break;
        }
        this.track(claimed.job, claimed.token).then(
          () => this.schedule(0),
          (error: unknown) => {
            this.logger.error({ event: 'job_runner_failed', ...describeError(error) });
            this.schedule(this.options.pollMs);
          },
        );
      }
    } catch (error) {
      this.logger.error({ event: 'job_runner_failed', ...describeError(error) });
    } finally {
      this.filling = false;
    }
    this.schedule(this.options.pollMs);
  }

  private schedule(delay: number) {
    if (this.stopped) {
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.fill(), delay);
    this.timer.unref();
  }

  private async claim(scope: JobScope) {
    const types = [...this.handlers].flatMap(([type, { policy }]) =>
      (!scope.types || scope.types.includes(type)) && this.hasRoom(type, policy) ? [type] : [],
    );
    // A restored database would do again what was done, and undo what was decided, since.
    if (types.length === 0 || (await this.continuity.locked())) {
      return undefined;
    }
    const now = new Date();
    const token = randomUUID();
    const before = await this.jobsRepository.jobs.findOneAndUpdate(
      {
        type: { $in: types },
        ...(scope.keys && { key: { $in: [...scope.keys] } }),
        $or: [
          { status: 'pending', nextRunAt: { $lte: now } },
          // A worker that stopped without finishing: its lease has run out.
          { status: 'running', 'lease.until': { $lt: now } },
        ],
      },
      {
        $set: {
          status: 'running',
          lease: { token, until: new Date(now.getTime() + this.options.leaseMs) },
          startedAt: now,
          updatedAt: now,
        },
        $unset: { progress: true },
        $inc: { attempts: 1 },
      },
      { sort: { nextRunAt: 1 }, returnDocument: 'before' },
    );
    if (!before) {
      return undefined;
    }
    if (before.status === 'running') {
      await this.record(before, before.attempts, now, 'lease_lost', 'lease_expired');
    }
    const job: Job = {
      ...before,
      status: 'running',
      attempts: before.attempts + 1,
      lease: { token, until: new Date(now.getTime() + this.options.leaseMs) },
    };
    return { job, token };
  }

  /** Hands back a job claimed but never started: it is due again, and the claim isn't an attempt. */
  private async release(job: Job, token: string) {
    await this.jobsRepository.jobs.updateOne(
      { _id: job._id, status: 'running', 'lease.token': token },
      {
        $set: { status: 'pending', updatedAt: new Date() },
        $unset: { lease: true },
        $inc: { attempts: -1 },
      },
    );
  }

  private async execute(job: Job, token: string) {
    const startedAt = new Date();
    if (job.cancelRequested) {
      await this.finish(job, token, startedAt, { kind: 'cancelled', reason: 'cancelled' });
      return;
    }
    // A worker can stop after its last allowed attempt began; don't exceed the limit.
    if (job.attempts > job.maxAttempts) {
      await this.finish(job, token, startedAt, { kind: 'failed', reason: 'attempts_exhausted' });
      return;
    }
    const handler = this.handlers.get(job.type)?.handler;
    if (!handler) {
      return;
    }

    const controller = new AbortController();
    this.controllers.add(controller);
    let heard = Date.now();
    let latest: JobProgress | undefined;
    const progress = (done: number, total?: number) => {
      heard = Date.now();
      latest = { done, ...(total !== undefined && { total }), at: new Date(heard) };
    };
    // A handler that never settles would keep its lease, and its slot, for ever.
    let watch: NodeJS.Timeout | undefined;
    const stuck = new Promise<never>((_resolve, reject) => {
      const { stuckMs } = this.options;
      watch = setInterval(
        () => {
          if (Date.now() - heard > stuckMs) {
            reject(new Stuck());
            controller.abort();
          }
        },
        Math.min(10_000, Math.ceil(stuckMs / 4)),
      );
      watch.unref();
    });
    const heartbeat = setInterval(() => {
      void this.jobsRepository.jobs
        .updateOne(
          { _id: job._id, status: 'running', 'lease.token': token },
          {
            $set: {
              'lease.until': new Date(Date.now() + this.options.leaseMs),
              ...(latest && { progress: latest }),
            },
          },
        )
        .then((result) => {
          if (result.matchedCount === 0) {
            controller.abort();
          }
        })
        .catch(() => undefined);
    }, this.options.leaseMs / 3);
    heartbeat.unref();

    let outcome: Outcome;
    try {
      const work = handler(job, { attempt: job.attempts, signal: controller.signal, progress });
      const result = await Promise.race([work, stuck]);
      outcome = result ? { kind: 'cancelled', reason: result.cancelled } : { kind: 'succeeded' };
    } catch (error) {
      if (error instanceof GiveUp) {
        outcome = { kind: 'failed', reason: error.reason };
      } else if (error instanceof RetryLater) {
        outcome = {
          kind: 'retry',
          reason: error.reason,
          ...(error.delayMs !== undefined && { delayMs: error.delayMs }),
        };
      } else if (error instanceof Postpone) {
        outcome = { kind: 'postponed', reason: error.reason, delayMs: error.delayMs };
      } else if (error instanceof Stuck) {
        outcome = { kind: 'retry', reason: 'no_progress' };
      } else {
        // Unknown errors may carry personal data in their message: record the kind only.
        outcome = {
          kind: 'retry',
          reason: controller.signal.aborted ? 'aborted' : 'error',
          error: kindOf(error),
        };
      }
    } finally {
      clearInterval(watch);
      clearInterval(heartbeat);
      this.controllers.delete(controller);
    }
    if (outcome.kind === 'postponed') {
      await this.postpone(job, token, startedAt, outcome);
    } else {
      await this.finish(job, token, startedAt, outcome);
    }
  }

  /** Hands a job back for later. The claim wasn't an attempt; a cancellation asked for wins. */
  private async postpone(
    job: Job,
    token: string,
    startedAt: Date,
    { reason, delayMs }: Extract<Outcome, { kind: 'postponed' }>,
  ) {
    const now = new Date();
    const { matchedCount } = await this.jobsRepository.jobs.updateOne(
      {
        _id: job._id,
        status: 'running',
        'lease.token': token,
        cancelRequested: { $ne: true },
      },
      {
        $set: {
          status: 'pending',
          lastReason: reason,
          nextRunAt: new Date(now.getTime() + Math.max(0, delayMs)),
          updatedAt: now,
        },
        $unset: { lease: true },
        $inc: { attempts: -1 },
      },
    );
    if (matchedCount === 0) {
      await this.finish(job, token, startedAt, { kind: 'cancelled', reason: 'cancelled' });
      return;
    }
    this.logger.debug({
      event: 'job_postponed',
      jobType: job.type,
      jobId: job._id,
      reason,
    });
  }

  private backoff({ type, attempts: attempt }: Job) {
    const { backoffBaseMs, backoffMaxMs } = {
      ...this.options,
      ...this.handlers.get(type)?.policy,
    };
    const delay = Math.min(backoffBaseMs * 2 ** (attempt - 1), backoffMaxMs);
    // Jitter spreads retries out; it is not a security value.
    return Math.round(delay * (0.8 + Math.random() * 0.4));
  }

  /** Every write is fenced by the lease token, so a worker that lost its lease changes nothing. */
  private async finish(
    job: Job,
    token: string,
    startedAt: Date,
    outcome: Exclude<Outcome, { kind: 'postponed' }>,
  ) {
    const now = new Date();
    const fence = { _id: job._id, status: 'running' as const, 'lease.token': token };
    const kind = outcome.kind === 'retry' ? outcome.error : undefined;
    const lastError = errorText(kind);
    const done = (status: 'succeeded' | 'failed' | 'cancelled', reason?: string) => ({
      $set: {
        ...(lastError && { lastError }),
        status,
        updatedAt: now,
        finishedAt: now,
        purgeAt: purgeDate(now),
        ...(reason && { lastReason: reason }),
      },
      $unset: { lease: true as const },
    });

    let recorded: JobAttemptOutcome = outcome.kind;
    let reason: string | undefined = outcome.kind === 'succeeded' ? undefined : outcome.reason;
    let matched: number;
    if (outcome.kind === 'retry') {
      if (job.attempts >= job.maxAttempts) {
        recorded = 'failed';
        matched = (await this.jobsRepository.jobs.updateOne(fence, done('failed', outcome.reason)))
          .matchedCount;
      } else {
        // A cancellation requested while running wins over a retry.
        matched = (
          await this.jobsRepository.jobs.updateOne(
            { ...fence, cancelRequested: { $ne: true } },
            {
              $set: {
                status: 'pending',
                lastReason: outcome.reason,
                ...(lastError && { lastError }),
                nextRunAt: new Date(now.getTime() + (outcome.delayMs ?? this.backoff(job))),
                updatedAt: now,
              },
              $unset: { lease: true },
            },
          )
        ).matchedCount;
        if (matched === 0) {
          matched = (
            await this.jobsRepository.jobs.updateOne(fence, done('cancelled', 'cancelled'))
          ).matchedCount;
          if (matched) {
            recorded = 'cancelled';
            reason = 'cancelled';
          }
        }
      }
    } else {
      matched = (await this.jobsRepository.jobs.updateOne(fence, done(outcome.kind, reason)))
        .matchedCount;
    }
    if (matched === 0) {
      // Another worker holds the job now: its result stands, and this one is only history.
      recorded = 'lease_lost';
      reason = 'lease_lost';
    }
    const fields = {
      event: 'job_finished',
      jobType: job.type,
      jobId: job._id,
      attempt: job.attempts,
      outcome: recorded,
      ...(reason && { reason }),
      ...kind,
      durationMs: now.getTime() - startedAt.getTime(),
    };
    if (recorded === 'failed') {
      this.logger.error(fields);
    } else if (recorded === 'retry' || recorded === 'lease_lost') {
      this.logger.warn(fields);
    } else {
      this.logger.info(fields);
    }
    await this.record(job, job.attempts, startedAt, recorded, reason, now, lastError);
  }

  private async record(
    job: Job,
    attempt: number,
    startedAt: Date,
    outcome: JobAttemptOutcome,
    reason?: string,
    finishedAt = new Date(),
    error?: string,
  ) {
    await this.jobsRepository.jobAttempts
      .insertOne({
        _id: randomUUID(),
        jobId: job._id,
        ...(job.orgId && { orgId: job.orgId }),
        type: job.type,
        attempt,
        startedAt,
        finishedAt,
        outcome,
        ...(reason && { reason }),
        ...(error && { error }),
        purgeAt: purgeDate(finishedAt),
      })
      .catch((error: unknown) => {
        this.logger.error({ event: 'job_history_failed', jobId: job._id, ...describeError(error) });
      });
  }
}
