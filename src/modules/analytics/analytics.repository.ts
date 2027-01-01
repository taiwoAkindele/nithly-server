import { Injectable } from '@nestjs/common';
import type { AnalyticsChannel, CampaignTags } from '@nithly/contracts';
import { Database } from '../../database/database.js';
import { type Scope, tenant } from '../../database/tenant-collection.js';

type Environment = 'production' | 'development';
export type Device = 'mobile' | 'tablet' | 'desktop';
/** Normalised campaign tags: lower-cased, bounded, nothing personal-looking. */
export type Tags = { [Key in keyof CampaignTags]?: string };

/** One visit, recorded only after the visitor's tracking consent. */
export type AnalyticsSession = {
  _id: string;
  orgId: string;
  websiteId: string;
  environmentId: string;
  environment: Environment;
  /** The digest of the script's random reference for the visit; unique within the environment. */
  sessionId: string;
  /** The digest of the script's random reference for the browser. */
  visitorId: string;
  /**
   * How the reference that a form is sent with is found: see visit-references.ts. Visits from
   * before one visit covered all tabs of a browser have none, and hold plain references.
   */
  handle?: string;
  /** When the visit began, by this server's clock, as nearly as its messages can say. */
  beganAt?: Date;
  /** The device's clock couldn't be relied on, or a time was impossible. */
  unsure?: true;
  /** The visitor withdrew their consent. Nothing is added or tied to the visit any more. */
  withdrawnAt?: Date;
  /** The last references that forms were sent with. Each works once. */
  used?: string[];
  startedAt: Date;
  lastSeenAt: Date;
  landingPath: string;
  referrerHost?: string;
  channel: AnalyticsChannel;
  utm?: Tags;
  device?: Device;
  pageViews: number;
  /** Whether a response accepted during the visit still counts. Missing on the earliest visits. */
  converted?: boolean;
  /**
   * How many of its responses count now; `converted` follows from it. Missing on visits from
   * before a spam review could correct them, whose `converted` can't be relied on.
   */
  acceptedResponses?: number;
  /** +1 whenever a response is linked or changes, as a lock: deleting the visit conflicts. */
  outcomeRevision?: number;
  /** Removed by MongoDB after this (TTL). */
  expiresAt: Date;
};

export type AnalyticsPageView = {
  _id: string;
  orgId: string;
  websiteId: string;
  environmentId: string;
  environment: Environment;
  sessionId: string;
  visitorId: string;
  /** The script's random reference for the event: a resend of it is recognised. */
  eventId: string;
  /** Forms seen on a page were recorded until one visit covered all tabs. */
  kind: 'page' | 'form_view';
  path: string;
  /** The event's place in its visit. Two tabs can take the same one: their order is unknown. */
  n?: number;
  /** When it happened isn't certain. */
  unsure?: true;
  at: Date;
  expiresAt: Date;
};

/**
 * A visitor's restricted deletion credential, as the server keeps it: only the SHA-256 digest of
 * the browser's random key, scoped to one visitor in one website environment. It can delete that
 * visitor's past analytics once; it is never used to identify, restore or link visits. It expires
 * with the visitor's last visit and is removed when used.
 */
export type AnalyticsDeletionKey = {
  /** SHA-256 digest (hex) of the browser's key. */
  _id: string;
  orgId: string;
  websiteId: string;
  environmentId: string;
  environment: Environment;
  visitorId: string;
  createdAt: Date;
  /** The visitor asked for the deletion, and it isn't finished. */
  requestedAt?: Date;
  /** The visitor's latest visit expiry: removed by MongoDB after this (TTL). */
  expiresAt: Date;
};

/** A visit, visitor or deletion credential that nothing may be added to. See closed-visits.ts. */
export type ClosedVisit = {
  /** The website environment and the digest. */
  _id: string;
  orgId: string;
  websiteId: string;
  environmentId: string;
  at: Date;
  /** Removed by MongoDB after this (TTL). */
  expiresAt: Date;
};

/** Which visit a response was sent in, so a later spam review can correct it. See visit-outcomes.ts. */
export type VisitOutcome = {
  /** The response's ID. */
  _id: string;
  orgId: string;
  visitId: string;
  /** Whether the response counts towards the visit now. */
  counted: boolean;
  /** When the visit was to expire: removed by MongoDB after this (TTL). */
  expiresAt: Date;
};

export type RejectionReason = 'origin' | 'rate' | 'quota' | 'invalid' | 'bot' | 'disabled';
/** What one environment sent on one UTC day: counts only. */
export type AnalyticsUsage = {
  _id: string;
  orgId: string;
  websiteId: string;
  environmentId: string;
  environment: Environment;
  day: string;
  accepted: number;
  rejected?: Partial<Record<RejectionReason, number>>;
  lastAcceptedAt?: Date;
  /**
   * When the first and the last events were refused because the day's limit was reached, or the
   * server had too much to do. Visits are missing from between the two. A day that has them is
   * kept for as long as visits can be, so that reports still know.
   */
  missedFrom?: Date;
  missedTo?: Date;
  /**
   * When visits may be missing, and nobody can tell: many messages were refused or left out, and
   * only a few addresses sent them. Mostly that is a robot, so reports say it and change nothing.
   */
  doubtedFrom?: Date;
  doubtedTo?: Date;
  /** The limit was reached: written in the log once. */
  limitReached?: true;
  expiresAt: Date;
};

/** When the deployment was counting visits. One document: see counting-record.ts. */
export type Counting = { _id: 'service'; periods: { from: Date; through: Date }[] };

/** Owns `analytics_sessions`, `analytics_page_views`, `analytics_usage`, `analytics_deletion_keys`, `analytics_closed_visits`, `analytics_counting`, `visit_outcomes`: their documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class AnalyticsRepository {
  constructor(private readonly database: Database) {}

  get counting() {
    return this.database.collection<Counting>('analytics_counting');
  }
  sessions(scope: Scope) {
    return tenant(this.database.collection<AnalyticsSession>('analytics_sessions'), scope);
  }
  pageViews(scope: Scope) {
    return tenant(this.database.collection<AnalyticsPageView>('analytics_page_views'), scope);
  }
  closedVisits(scope: Scope) {
    return tenant(this.database.collection<ClosedVisit>('analytics_closed_visits'), scope);
  }
  outcomes(scope: Scope) {
    return tenant(this.database.collection<VisitOutcome>('visit_outcomes'), scope);
  }
  usage(scope: Scope) {
    return tenant(this.database.collection<AnalyticsUsage>('analytics_usage'), scope);
  }
  deletionKeys(scope: Scope) {
    return tenant(this.database.collection<AnalyticsDeletionKey>('analytics_deletion_keys'), scope);
  }
}
