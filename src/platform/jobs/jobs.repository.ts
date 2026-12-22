import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Database } from '../../database/database.js';

export type JobStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
/** A scalar reference such as an ID or a count. Never personal data or form answers. */
export type JobValue = string | number | boolean | null;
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
  purgeAt: Date;
};

/** Index names that callers map duplicate-key errors from. */
export const jobIndexes = {
  jobKey: 'job_key',
} as const;

/** Owns `jobs`, `job_attempts`: their documents and indexes. */
@Injectable()
export class JobsRepository implements OnModuleInit {
  constructor(private readonly database: Database) {}

  get jobs() {
    return this.database.collection<Job>('jobs');
  }
  get jobAttempts() {
    return this.database.collection<JobAttempt>('job_attempts');
  }

  /**
   * Declares the indexes on startup. Keep each definition exactly as it is: MongoDB refuses a
   * changed definition under the same name, and creates a second index under a new one.
   */
  async onModuleInit() {
    await this.database.connect();
    await Promise.all([
      this.jobs.createIndex({ key: 1 }, { unique: true, name: jobIndexes.jobKey }),
      this.jobs.createIndex({ status: 1, type: 1, nextRunAt: 1 }),
      this.jobs.createIndex({ status: 1, type: 1, 'lease.until': 1 }),
      this.jobs.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
      this.jobAttempts.createIndex({ jobId: 1, startedAt: 1 }),
      this.jobAttempts.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
    ]);
  }
}
