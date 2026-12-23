import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import type { WorkspaceScope } from '../access/scopes.js';
import { JobQueue } from './job-queue.js';
import type { JobValue } from './jobs.repository.js';

/** Something that happened to one record of one workspace. */
export type DomainEvent = {
  /** What happened, e.g. `submission.accepted`. */
  type: string;
  /** The record it happened to. With a subscriber's job type, it keys that subscriber's job. */
  subjectId: string;
  /** Identifiers only: a job is read by support, so never personal data or secrets. */
  payload: Record<string, JobValue>;
};

type Subscription = { job: string; maxAttempts?: number };

/**
 * Durable events for downstream work, on the existing job queue (the outbox). Publishing inside
 * the transaction that made the change queues one job per subscriber, keyed by the subscriber and
 * the subject, so they commit together or not at all, each subscriber retries on its own, and a
 * second publish of the same event adds nothing.
 *
 * Subscribers register as their module starts. The publisher never knows who they are. An event
 * reaches the subscribers registered when it is published; one added later doesn't see past
 * events (it would need a backfill, run as a migration).
 */
@Injectable()
export class Events {
  private readonly subscriptions = new Map<string, Subscription[]>();

  constructor(private readonly jobs: JobQueue) {}

  /** Runs `job` (a registered job type) once for each `event`. */
  subscribe(event: string, subscription: Subscription) {
    const current = this.subscriptions.get(event) ?? [];
    if (!current.some(({ job }) => job === subscription.job)) {
      this.subscriptions.set(event, [...current, subscription]);
    }
  }

  /** The job types that handle an event, for tests and support. */
  subscribers(event: string) {
    return (this.subscriptions.get(event) ?? []).map(({ job }) => job);
  }

  private jobsFor(scope: WorkspaceScope, event: DomainEvent) {
    return (this.subscriptions.get(event.type) ?? []).map(({ job, maxAttempts }) => ({
      key: eventJobKey(job, event.subjectId),
      type: job,
      orgId: scope.orgId,
      payload: event.payload,
      ...(maxAttempts && { maxAttempts }),
    }));
  }

  /** Queues the event's work, inside the transaction that made it happen. */
  async publish(session: ClientSession, scope: WorkspaceScope, event: DomainEvent) {
    for (const job of this.jobsFor(scope, event)) {
      await this.jobs.enqueue(session, job);
    }
  }

  /**
   * Withdraws an event that no longer holds (a response marked spam, restricted or erased): each
   * subscriber's job is cancelled if pending, or stopped before it does more if running.
   */
  async retract(
    session: ClientSession,
    event: Pick<DomainEvent, 'type' | 'subjectId'>,
    reason: string,
  ) {
    for (const { job } of this.subscriptions.get(event.type) ?? []) {
      await this.jobs.cancel(session, eventJobKey(job, event.subjectId), reason);
    }
  }

  /** Publishes a retracted event again: cancelled work runs again, finished work doesn't. */
  async republish(session: ClientSession, scope: WorkspaceScope, event: DomainEvent) {
    for (const job of this.jobsFor(scope, event)) {
      await this.jobs.restart(session, job);
    }
  }
}

/** A subscriber's job for one subject: `submission.notify:<submissionId>`, for example. */
export const eventJobKey = (job: string, subjectId: string) => `${job}:${subjectId}`;
