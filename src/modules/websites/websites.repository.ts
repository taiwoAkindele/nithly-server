import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Database } from '../../database/database.js';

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
};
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

/** Owns `websites`, `website_domains`, `domain_verifications`, `website_environments`: their documents and indexes. */
@Injectable()
export class WebsitesRepository implements OnModuleInit {
  constructor(private readonly database: Database) {}

  get websites() {
    return this.database.collection<Website>('websites');
  }
  get websiteDomains() {
    return this.database.collection<WebsiteDomain>('website_domains');
  }
  get domainVerifications() {
    return this.database.collection<DomainVerification>('domain_verifications');
  }
  get websiteEnvironments() {
    return this.database.collection<WebsiteEnvironment>('website_environments');
  }

  /**
   * Declares the indexes on startup. Keep each definition exactly as it is: MongoDB refuses a
   * changed definition under the same name, and creates a second index under a new one.
   */
  async onModuleInit() {
    await this.database.connect();
    await Promise.all([
      this.websites.createIndex(
        { orgId: 1, createdBy: 1, operationId: 1 },
        { unique: true, name: websiteIndexes.websiteOperation },
      ),
      this.websites.createIndex({ orgId: 1, status: 1, createdAt: -1, _id: -1 }),
      this.websiteDomains.createIndex(
        { hostname: 1 },
        {
          unique: true,
          name: websiteIndexes.verifiedHostname,
          partialFilterExpression: { status: 'verified' },
        },
      ),
      this.websiteDomains.createIndex(
        { orgId: 1, hostname: 1 },
        {
          unique: true,
          name: websiteIndexes.liveHostname,
          partialFilterExpression: { status: { $in: ['unverified', 'verified'] } },
        },
      ),
      this.websiteDomains.createIndex(
        { websiteId: 1, primary: 1 },
        {
          unique: true,
          name: websiteIndexes.livePrimary,
          partialFilterExpression: { primary: true, status: { $in: ['unverified', 'verified'] } },
        },
      ),
      this.websiteDomains.createIndex({ orgId: 1, websiteId: 1, status: 1, releasedAt: -1 }),
      this.domainVerifications.createIndex(
        { domainId: 1 },
        {
          unique: true,
          name: websiteIndexes.activeChallenge,
          partialFilterExpression: { state: 'active' },
        },
      ),
      this.domainVerifications.createIndex({ orgId: 1, websiteId: 1, createdAt: -1 }),
      this.websiteEnvironments.createIndex({ websiteId: 1, environment: 1 }, { unique: true }),
    ]);
  }
}
