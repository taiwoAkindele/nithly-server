import { Injectable } from '@nestjs/common';
import { Database } from '../../database/database.js';
import { type Scope, tenant } from '../../database/tenant-collection.js';

export type Website = {
  _id: string;
  orgId: string;
  name: string;
  status: 'active' | 'archived';
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  archivedAt?: Date;
  archivedBy?: string;
  /** +1 on every change. Edits send the revision they saw, so a stale page is refused. */
  revision: number;
  /** Idempotent create: the caller's key, and a digest of what was asked for with it. */
  operationId: string;
  requestDigest: string;
  /**
   * +1 by every production submission, inside its transaction. Every change to the website
   * (archive, domain release, verification) also writes this document, so a submission racing
   * one of them conflicts and is checked again against the new state.
   */
  intakeSequence?: number;
  /** +1 by every change that counts the website's forms against their limit. */
  formRevision?: number;
  /** Serializes API key creation on this website. */
  apiKeyRevision?: number;
  /** Whether its owners want its visits counted, and since when. Missing is on. */
  visitAnalytics?: { enabled: boolean; since?: Date };
  /**
   * When its visits weren't counted, because its owners had switched that off or archived it: the
   * latest ones that are over. Reports tell them from times without visits.
   */
  visitPauses?: { from: Date; to: Date }[];
  /**
   * Beginnings of page addresses after which its owners want nothing recorded, such as `/staff`.
   * Cleaned as page addresses are. What applies them is in analytics.
   */
  hiddenPaths?: string[];
  /** Its own daily number of analytics events, set by support. Before the workspace's. */
  analyticsDailyEvents?: number;
  /**
   * What earlier releases read instead. `enabled` is kept off for them, so that after a rollback
   * they collect nothing. A website that one of them made may still say what its owners chose.
   */
  analytics?: { enabled?: boolean; arrivalContext?: boolean };
};

/** A website's analytics choices with the defaults filled in. */
export const websiteAnalyticsOf = (website: Pick<Website, 'analytics' | 'visitAnalytics'>) => ({
  enabled: website.visitAnalytics?.enabled ?? website.analytics?.enabled !== false,
  arrivalContext: website.analytics?.arrivalContext !== false,
});
/** How many pauses a website remembers. */
export const visitPausesKept = 100;
export type WebsiteDomain = {
  _id: string;
  orgId: string;
  websiteId: string;
  hostname: string;
  primary: boolean;
  status: 'unverified' | 'verified' | 'released';
  createdAt: Date;
  verifiedAt?: Date;
  releasedAt?: Date;
  releaseReason?: 'owner_released' | 'domain_changed' | 'support_recovery';
  /**
   * +1 by every accepted submission, inside its transaction, so a release committed at the same
   * time conflicts with the submission instead of slipping past it.
   */
  intakeSequence?: number;
};
export type VerificationOutcome = 'not_found' | 'mismatch' | 'lookup_failed' | 'claimed_elsewhere';
export type DomainVerification = {
  _id: string;
  orgId: string;
  websiteId: string;
  domainId: string;
  hostname: string;
  /** Published in public DNS by design, so stored as is. Never logged; not returned once used. */
  token: string;
  state: 'active' | 'superseded' | 'succeeded';
  expiresAt: Date;
  createdAt: Date;
  lastCheckedAt?: Date;
  lastResult?: VerificationOutcome;
  checkCount: number;
};
export type WebsiteEnvironment = {
  /** A public identifier, not a credential. */
  _id: string;
  orgId: string;
  websiteId: string;
  environment: 'production' | 'development';
  createdAt: Date;
};

/** Index names that callers map duplicate-key errors from. */
export const websiteIndexes = {
  websiteOperation: 'website_operation',
  liveHostname: 'live_hostname_per_workspace',
  verifiedHostname: 'verified_hostname',
  livePrimary: 'live_primary_per_website',
  activeChallenge: 'active_challenge_per_domain',
} as const;

/** Owns `websites`, `website_domains`, `domain_verifications`, `website_environments`: their documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class WebsitesRepository {
  constructor(private readonly database: Database) {}

  websites(scope: Scope) {
    return tenant(this.database.collection<Website>('websites'), scope);
  }
  websiteDomains(scope: Scope) {
    return tenant(this.database.collection<WebsiteDomain>('website_domains'), scope);
  }
  domainVerifications(scope: Scope) {
    return tenant(this.database.collection<DomainVerification>('domain_verifications'), scope);
  }
  websiteEnvironments(scope: Scope) {
    return tenant(this.database.collection<WebsiteEnvironment>('website_environments'), scope);
  }
}
