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
  /** The script's random reference for the visit; unique within the environment. */
  sessionId: string;
  /** The script's random reference for the browser, kept on the visitor's device. */
  visitorId: string;
  startedAt: Date;
  lastSeenAt: Date;
  landingPath: string;
  referrerHost?: string;
  channel: AnalyticsChannel;
  utm?: Tags;
  device?: Device;
  pageViews: number;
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
  kind: 'page' | 'form_view';
  path: string;
  at: Date;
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
  expiresAt: Date;
};

/** Owns `analytics_sessions`, `analytics_page_views`, `analytics_usage`: their documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class AnalyticsRepository {
  constructor(private readonly database: Database) {}

  sessions(scope: Scope) {
    return tenant(this.database.collection<AnalyticsSession>('analytics_sessions'), scope);
  }
  pageViews(scope: Scope) {
    return tenant(this.database.collection<AnalyticsPageView>('analytics_page_views'), scope);
  }
  usage(scope: Scope) {
    return tenant(this.database.collection<AnalyticsUsage>('analytics_usage'), scope);
  }
}
