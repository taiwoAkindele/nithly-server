import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { duplicateKey } from '../../database/database.js';
import { type Job, JobsRepository, type JobValue } from './jobs.repository.js';

/** Finished jobs and their attempt history are kept this long for support, then removed. */
const historyDays = 90;
export const purgeDate = (from: Date) =>
  new Date(from.getTime() + historyDays * 24 * 60 * 60 * 1000);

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

/**
 * Not now, and nothing went wrong: the job is waiting for something else (a limit to pass, a
 * record to exist). It runs again later without using up an attempt or adding to its history, so
 * whoever postpones it must also decide when waiting has gone on for too long.
 */
export class Postpone extends Error {
  constructor(
    readonly reason: string,
    readonly delayMs: number,
  ) {
    super(reason);
  }
}

export type JobContext = {
  attempt: number;
  /** Aborted when the worker loses its lease, the job stops moving or the process shuts down. */
  signal: AbortSignal;
  /**
   * Says the job got somewhere. One that says nothing for 15 minutes is taken to be stuck, and
   * tried again; anything that can run that long calls it after every batch.
   */
  progress(done: number, total?: number): void;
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
  constructor(private readonly jobsRepository: JobsRepository) {}

  /**
   * Adds the job unless one with the same key exists. Inside a transaction a duplicate-key error
   * would abort the whole transaction, so this inserts only when absent instead.
   */
  async enqueue(session: ClientSession | undefined, job: NewJob) {
    const now = new Date();
    const insert = () =>
      this.jobsRepository.jobs.updateOne(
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
    const pending = await this.jobsRepository.jobs.updateOne(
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
    const running = await this.jobsRepository.jobs.updateOne(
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
    const revived = await this.jobsRepository.jobs.updateOne(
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
    const running = await this.jobsRepository.jobs.updateOne(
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

  /**
   * Gives jobs that ended as `failed` a fresh set of attempts, oldest first. For recovery once
   * the cause is fixed: handlers already make repeated work harmless. With an ID, only that one.
   */
  async retryFailed(type: string, limit: number, id?: string) {
    const failed = await this.jobsRepository.jobs
      .find(
        { status: 'failed', type, ...(id && { _id: id }) },
        { projection: { _id: 1 }, sort: { finishedAt: 1 }, limit },
      )
      .toArray();
    const now = new Date();
    const { modifiedCount } = await this.jobsRepository.jobs.updateMany(
      { _id: { $in: failed.map(({ _id }) => _id) }, status: 'failed' },
      {
        $set: { status: 'pending', attempts: 0, nextRunAt: now, updatedAt: now },
        $unset: { finishedAt: true, purgeAt: true, lastReason: true, cancelRequested: true },
      },
    );
    return modifiedCount;
  }

  find(key: string) {
    return this.jobsRepository.jobs.findOne({ key });
  }
}
