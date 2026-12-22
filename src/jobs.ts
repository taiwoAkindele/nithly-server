import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Module,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { CONFIG, type Config } from './config.js';
import {
  Database,
  duplicateKey,
  type Job,
  type JobAttemptOutcome,
  type JobValue,
} from './database.js';

/** Finished jobs and their attempt history are kept this long for support, then removed. */
const historyDays = 90;
const purgeDate = (from: Date) => new Date(from.getTime() + historyDays * 24 * 60 * 60 * 1000);

/** A temporary failure: the runner tries again later, up to the job's attempt limit. */
export class RetryLater extends Error {
  constructor(
    readonly reason: string,
    readonly delayMs?: number,
  ) {
    super(reason);
  }
}

/** A failure that another attempt cannot fix. The job ends as `failed`. */
export class GiveUp extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export type JobContext = {
  attempt: number;
  /** Aborted when the worker loses its lease or the process shuts down. */
  signal: AbortSignal;
};

/** Returning `{ cancelled }` ends the job without doing it, e.g. when it no longer applies. */
export type JobHandler = (job: Job, context: JobContext) => Promise<void | { cancelled: string }>;

export type NewJob = {
  key: string;
  type: string;
  orgId?: string;
  payload: Record<string, JobValue>;
  runAt?: Date;
  maxAttempts?: number;
};

/**
 * Queues background work. Call `enqueue` inside the transaction that makes the work necessary,
 * so the change and its job commit together or not at all.
 */
@Injectable()
export class JobQueue {
  constructor(private readonly db: Database) {}

  /**
   * Adds the job unless one with the same key exists. Inside a transaction a duplicate-key error
   * would abort the whole transaction, so this inserts only when absent instead.
   */
  async enqueue(session: ClientSession | undefined, job: NewJob) {
    const now = new Date();
    const insert = () =>
      this.db.jobs.updateOne(
        { key: job.key },
        {
          $setOnInsert: {
            _id: randomUUID(),
            key: job.key,
            type: job.type,
            ...(job.orgId && { orgId: job.orgId }),
            payload: job.payload,
            status: 'pending',
            attempts: 0,
            maxAttempts: job.maxAttempts ?? 5,
            nextRunAt: job.runAt ?? now,
            createdAt: now,
            updatedAt: now,
          },
        },
        { upsert: true, ...(session && { session }) },
      );
    try {
      return { created: (await insert()).upsertedCount === 1 };
    } catch (error) {
      // Outside a transaction, two concurrent inserts of one key can race; the loser is a no-op.
      if (!session && duplicateKey(error)) {
        return { created: false };
      }
      throw error;
    }
  }

  /**
   * Stops a job that hasn't finished. A pending job is cancelled now; a running job is marked,
   * and its worker cancels it instead of retrying. A finished job is left as it is.
   */
  async cancel(session: ClientSession | undefined, key: string, reason: string) {
    const now = new Date();
    const options = session ? { session } : {};
    const pending = await this.db.jobs.updateOne(
      { key, status: 'pending' },
      {
        $set: {
          status: 'cancelled',
          lastReason: reason,
          updatedAt: now,
          finishedAt: now,
          purgeAt: purgeDate(now),
        },
      },
      options,
    );
    if (pending.modifiedCount === 1) {
      return 'cancelled' as const;
    }
    const running = await this.db.jobs.updateOne(
      { key, status: 'running' },
      { $set: { cancelRequested: true, lastReason: reason, updatedAt: now } },
      options,
    );
    return running.modifiedCount === 1 ? ('cancelling' as const) : ('finished' as const);
  }

  /**
   * Runs a cancelled job again from the start, or withdraws a cancellation a running job hasn't
   * acted on yet. A job that ran to the end is left as it is; one that never existed is added.
   */
  async restart(session: ClientSession, job: NewJob) {
    const now = new Date();
    const revived = await this.db.jobs.updateOne(
      { key: job.key, status: 'cancelled' },
      {
        $set: { status: 'pending', attempts: 0, nextRunAt: now, updatedAt: now },
        $unset: { finishedAt: true, purgeAt: true, lastReason: true, cancelRequested: true },
      },
      { session },
    );
    if (revived.modifiedCount === 1) {
      return 'restarted' as const;
    }
    const running = await this.db.jobs.updateOne(
      { key: job.key, status: 'running', cancelRequested: true },
      { $unset: { cancelRequested: true }, $set: { updatedAt: now } },
      { session },
    );
    if (running.modifiedCount === 1) {
      return 'resumed' as const;
    }
    const { created } = await this.enqueue(session, job);
    return created ? ('added' as const) : ('unchanged' as const);
  }

  find(key: string) {
    return this.db.jobs.findOne({ key });
  }
}

/** Narrows which jobs `runOnce` may claim. */
export type JobScope = { types?: readonly string[]; keys?: readonly string[] };

type Outcome =
  | { kind: 'succeeded' }
  | { kind: 'cancelled'; reason: string }
  | { kind: 'retry'; reason: string; delayMs?: number }
  | { kind: 'failed'; reason: string };

/**
 * Runs queued jobs in this process. Several runners, in this process or others, can share one
 * database: a job is claimed atomically with a lease, and only the lease holder can finish it.
 * A worker that stops (crash, deploy) loses its lease when it expires and the job is retried.
 * Delivery is at least once; handlers make repeated work harmless, e.g. with provider
 * idempotency keys.
 */
@Injectable()
export class JobRunner implements OnApplicationBootstrap, OnModuleDestroy {
  readonly options = {
    pollMs: 2_000,
    leaseMs: 60_000,
    concurrency: 4,
    backoffBaseMs: 30_000,
    backoffMaxMs: 60 * 60 * 1000,
    shutdownMs: 10_000,
  };
  private readonly handlers = new Map<string, JobHandler>();
  private readonly running = new Set<Promise<void>>();
  private readonly controllers = new Set<AbortController>();
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;

  constructor(
    private readonly db: Database,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  register(type: string, handler: JobHandler) {
    this.handlers.set(type, handler);
  }

  onApplicationBootstrap() {
    if (this.config.JOB_RUNNER === 'on') {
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
    const work: Promise<void>[] = [];
    while (work.length < this.options.concurrency) {
      const claimed = await this.claim(scope);
      if (!claimed) {
        break;
      }
      const task = this.execute(claimed.job, claimed.token).finally(() => {
        this.running.delete(task);
      });
      this.running.add(task);
      work.push(task);
    }
    await Promise.all(work);
    return work.length;
  }

  private schedule(delay: number) {
    if (this.stopped) {
      return;
    }
    this.timer = setTimeout(() => {
      this.runOnce()
        .catch(() => {
          console.error(JSON.stringify({ event: 'job_runner_failed' }));
        })
        .finally(() => this.schedule(this.options.pollMs));
    }, delay);
    this.timer.unref();
  }

  private async claim(scope: JobScope) {
    const types = [...this.handlers.keys()].filter(
      (type) => !scope.types || scope.types.includes(type),
    );
    if (types.length === 0) {
      return undefined;
    }
    const now = new Date();
    const token = randomUUID();
    const before = await this.db.jobs.findOneAndUpdate(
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
          updatedAt: now,
        },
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
    const handler = this.handlers.get(job.type);
    if (!handler) {
      return;
    }

    const controller = new AbortController();
    this.controllers.add(controller);
    const heartbeat = setInterval(() => {
      void this.db.jobs
        .updateOne(
          { _id: job._id, status: 'running', 'lease.token': token },
          { $set: { 'lease.until': new Date(Date.now() + this.options.leaseMs) } },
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
      const result = await handler(job, { attempt: job.attempts, signal: controller.signal });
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
      } else {
        // Unknown errors may carry personal data in their message: record the kind only.
        outcome = { kind: 'retry', reason: controller.signal.aborted ? 'aborted' : 'error' };
      }
    } finally {
      clearInterval(heartbeat);
      this.controllers.delete(controller);
    }
    await this.finish(job, token, startedAt, outcome);
  }

  private backoff(attempt: number) {
    const { backoffBaseMs, backoffMaxMs } = this.options;
    const delay = Math.min(backoffBaseMs * 2 ** (attempt - 1), backoffMaxMs);
    // Jitter spreads retries out; it is not a security value.
    return Math.round(delay * (0.8 + Math.random() * 0.4));
  }

  /** Every write is fenced by the lease token, so a worker that lost its lease changes nothing. */
  private async finish(job: Job, token: string, startedAt: Date, outcome: Outcome) {
    const now = new Date();
    const fence = { _id: job._id, status: 'running' as const, 'lease.token': token };
    const done = (status: 'succeeded' | 'failed' | 'cancelled', reason?: string) => ({
      $set: {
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
        matched = (await this.db.jobs.updateOne(fence, done('failed', outcome.reason)))
          .matchedCount;
      } else {
        // A cancellation requested while running wins over a retry.
        matched = (
          await this.db.jobs.updateOne(
            { ...fence, cancelRequested: { $ne: true } },
            {
              $set: {
                status: 'pending',
                lastReason: outcome.reason,
                nextRunAt: new Date(
                  now.getTime() + (outcome.delayMs ?? this.backoff(job.attempts)),
                ),
                updatedAt: now,
              },
              $unset: { lease: true },
            },
          )
        ).matchedCount;
        if (matched === 0) {
          matched = (await this.db.jobs.updateOne(fence, done('cancelled', 'cancelled')))
            .matchedCount;
          if (matched) {
            recorded = 'cancelled';
            reason = 'cancelled';
          }
        }
      }
    } else {
      matched = (await this.db.jobs.updateOne(fence, done(outcome.kind, reason))).matchedCount;
    }
    if (matched === 0) {
      // Another worker holds the job now: its result stands, and this one is only history.
      recorded = 'lease_lost';
      reason = 'lease_lost';
    }
    await this.record(job, job.attempts, startedAt, recorded, reason, now);
  }

  private async record(
    job: Job,
    attempt: number,
    startedAt: Date,
    outcome: JobAttemptOutcome,
    reason?: string,
    finishedAt = new Date(),
  ) {
    await this.db.jobAttempts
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
        purgeAt: purgeDate(finishedAt),
      })
      .catch(() => {
        console.error(JSON.stringify({ event: 'job_history_failed', jobId: job._id }));
      });
  }
}

@Module({ providers: [JobQueue, JobRunner], exports: [JobQueue, JobRunner] })
export class JobsModule {}
