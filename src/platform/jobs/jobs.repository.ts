import { Injectable } from '@nestjs/common';
import { Database } from '../../database/database.js';

export type JobStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
/** A scalar reference such as an ID or a count. Never personal data or form answers. */
export type JobValue = string | number | boolean | null;
/** How far a long job is: records done, of how many where it knows. Counts only. */
export type JobProgress = { done: number; total?: number; at: Date };
/**
 * One unit of background work. `key` is unique, so the same work is never queued twice.
 * The lease token fences a worker: only the holder of the current token can finish the job.
 */
export type Job = {
  _id: string;
  key: string;
  type: string;
  orgId?: string;
  payload: Record<string, JobValue>;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  nextRunAt: Date;
  lease?: { token: string; until: Date };
  cancelRequested?: boolean;
  /** A short code such as `timeout`; never a provider message or personal data. */
  lastReason?: string;
  /** For an unexpected error: its class and code, such as `MongoServerError:112`. */
  lastError?: string;
  /** When its current attempt began. Missing: an older server claimed it. */
  startedAt?: Date;
  progress?: JobProgress;
  createdAt: Date;
  updatedAt: Date;
  finishedAt?: Date;
  purgeAt?: Date;
};
export type JobAttemptOutcome = 'succeeded' | 'retry' | 'failed' | 'cancelled' | 'lease_lost';
export type JobAttempt = {
  _id: string;
  jobId: string;
  orgId?: string;
  type: string;
  attempt: number;
  startedAt: Date;
  finishedAt: Date;
  outcome: JobAttemptOutcome;
  reason?: string;
  error?: string;
  purgeAt: Date;
};

/** Index names that callers map duplicate-key errors from. */
export const jobIndexes = {
  jobKey: 'job_key',
} as const;

/** Owns `jobs`, `job_attempts`: their documents. Indexes are created by migrations. */
@Injectable()
export class JobsRepository {
  constructor(private readonly database: Database) {}

  get jobs() {
    return this.database.collection<Job>('jobs');
  }
  get jobAttempts() {
    return this.database.collection<JobAttempt>('job_attempts');
  }
}
