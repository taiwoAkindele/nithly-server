import {
  Global,
  Inject,
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { MongoClient, MongoServerError, type ClientSession, type Db } from 'mongodb';
import { CONFIG, type Config } from './config.js';

export type PasswordCredential = { salt: string; digest: string; version: string };
export type User = {
  _id: string;
  issuer: string;
  subject: string;
  email: string;
  emailVerifiedAt?: Date;
  firstName?: string;
  lastName?: string;
  /** The workspace the user last opened. Membership is rechecked on every read and write. */
  lastOrganizationId?: string;
  password?: PasswordCredential;
};
type Session = {
  _id: string;
  userId: string;
  expiresAt: Date;
  inviteHash?: string;
  passwordVersion?: string;
};
type PasswordReset = {
  _id: string;
  digest: string;
  expiresAt: Date;
  refreshAfter: Date;
  userId?: string;
  passwordVersion?: string;
  inviteId?: string | null;
};
type RegistrationLink = {
  _id: string;
  email: string;
  tokenHash: string;
  inviteId: string | null;
  expiresAt: Date;
  refreshAfter: Date;
};
type SignInAttempt = {
  _id: string;
  binding: string;
  verifier: string;
  nonce: string;
  expiresAt: Date;
  inviteHash?: string;
};
type Organization = {
  _id: string;
  name: string;
  createdBy: string;
  operationId: string;
  createdAt: Date;
  seatLimit?: number;
  seatRevision?: number;
  /** A workspace-specific override of DEFAULT_WORKSPACE_WEBSITES. */
  websiteLimit?: number;
  /** Raised by every write that counts websites against the limit, so they serialize. */
  websiteRevision?: number;
};
type Membership = {
  _id: string;
  orgId: string;
  userId: string;
  role: 'owner' | 'member';
  joinedAt?: Date;
  /** Raised by every permission-checked write, so a concurrent role change or removal conflicts. */
  accessRevision?: number;
};
export type Invitation = {
  _id: string;
  orgId: string;
  email: string;
  tokenHash: string;
  responseTokenHash?: string;
  pendingResponseTokenHash?: string;
  expiresAt: Date;
};
export type InvitationRecord = {
  _id: string;
  orgId: string;
  email: string;
  state: 'pending' | 'accepted' | 'rejected' | 'cancelled';
  expiresAt: Date;
  purgeAt: Date;
  invitedBy?: string;
  sentAt?: Date;
  delivery?: 'sending' | 'sent' | 'failed';
  deliveryAttemptId?: string;
  deliveryStartedAt?: Date;
};
type RateLimit = { _id: string; count: number; expiresAt: Date };
export type AuditAction =
  | 'account.password_changed'
  | 'workspace.created'
  | 'workspace.renamed'
  | 'invitation.sent'
  | 'invitation.resent'
  | 'invitation.cancelled'
  | 'member.joined'
  | 'member.removed'
  | 'website.created'
  | 'website.renamed'
  | 'website.domain_set'
  | 'website.domain_released'
  | 'website.verification_issued'
  | 'website.domain_verified'
  | 'website.domain_recovered'
  | 'website.archived'
  | 'website.restored';
export type AuditResource = {
  type: 'account' | 'workspace' | 'invitation' | 'membership' | 'website';
  id: string;
};
export type AuditDetails = Record<string, string | number | boolean | null>;
export type AuditEvent = {
  _id: string;
  actorUserId: string;
  action: AuditAction;
  resource: AuditResource;
  details?: AuditDetails;
  requestId: string;
  occurredAt: Date;
  /** Removed by MongoDB after this time (AUDIT_RETENTION_DAYS). */
  purgeAt: Date;
} & ({ scope: 'account' } | { scope: 'workspace'; orgId: string });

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
export const indexes = {
  websiteOperation: 'website_operation',
  liveHostname: 'live_hostname_per_workspace',
  verifiedHostname: 'verified_hostname',
  livePrimary: 'live_primary_per_website',
  activeChallenge: 'active_challenge_per_domain',
} as const;

export const duplicateKey = (error: unknown) =>
  error instanceof MongoServerError && error.code === 11000;

/** A duplicate-key error raised by one named unique index. */
export const duplicateOn = (error: unknown, index: string) =>
  duplicateKey(error) && (error as MongoServerError).message.includes(`index: ${index} `);

@Injectable()
export class Database implements OnModuleInit, OnModuleDestroy {
  private readonly client: MongoClient;
  private readonly db: Db;

  constructor(@Inject(CONFIG) config: Config) {
    this.client = new MongoClient(config.MONGODB_URI, {
      ...(config.production
        ? {
            tls: true,
            tlsInsecure: false,
            tlsAllowInvalidCertificates: false,
            tlsAllowInvalidHostnames: false,
          }
        : {}),
      serverSelectionTimeoutMS: 5_000,
      appName: 'nithly-marketing',
    });
    this.db = this.client.db(config.MONGODB_DATABASE);
  }

  get users() {
    return this.db.collection<User>('users');
  }
  get sessions() {
    return this.db.collection<Session>('sessions');
  }
  get passwordResets() {
    return this.db.collection<PasswordReset>('password_codes');
  }
  get registrationLinks() {
    return this.db.collection<RegistrationLink>('registration_links');
  }
  get signInAttempts() {
    return this.db.collection<SignInAttempt>('sign_in_attempts');
  }
  get organizations() {
    return this.db.collection<Organization>('organizations');
  }
  get memberships() {
    return this.db.collection<Membership>('memberships');
  }
  get invitations() {
    return this.db.collection<Invitation>('invitations');
  }
  get invitationHistory() {
    return this.db.collection<InvitationRecord>('invitation_history');
  }
  get rateLimits() {
    return this.db.collection<RateLimit>('rate_limits');
  }
  get auditEvents() {
    return this.db.collection<AuditEvent>('audit_events');
  }
  get websites() {
    return this.db.collection<Website>('websites');
  }
  get websiteDomains() {
    return this.db.collection<WebsiteDomain>('website_domains');
  }
  get domainVerifications() {
    return this.db.collection<DomainVerification>('domain_verifications');
  }
  get websiteEnvironments() {
    return this.db.collection<WebsiteEnvironment>('website_environments');
  }

  async onModuleInit() {
    await this.client.connect();
    const topology = await this.db.command({ hello: 1 });
    if (typeof topology.setName !== 'string') {
      throw new Error('A MongoDB replica set is required.');
    }
    await Promise.all([
      this.users.createIndex({ issuer: 1, subject: 1 }, { unique: true }),
      this.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.sessions.createIndex({ userId: 1 }),
      this.passwordResets.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.passwordResets.createIndex({ digest: 1 }),
      this.registrationLinks.createIndex({ tokenHash: 1 }, { unique: true }),
      this.registrationLinks.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.signInAttempts.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.organizations.createIndex({ createdBy: 1, operationId: 1 }, { unique: true }),
      this.memberships.createIndex({ orgId: 1, userId: 1 }, { unique: true }),
      this.memberships.createIndex({ userId: 1, orgId: 1 }),
      this.invitations.createIndex({ orgId: 1, email: 1 }, { unique: true }),
      this.invitations.createIndex({ tokenHash: 1 }, { unique: true }),
      this.invitations.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.invitationHistory.createIndex({ orgId: 1 }),
      this.invitationHistory.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
      this.rateLimits.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.auditEvents.createIndex(
        { orgId: 1, occurredAt: -1, _id: -1 },
        { partialFilterExpression: { scope: 'workspace' } },
      ),
      this.auditEvents.createIndex({ actorUserId: 1, occurredAt: -1 }),
      this.auditEvents.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
      this.websites.createIndex(
        { orgId: 1, createdBy: 1, operationId: 1 },
        { unique: true, name: indexes.websiteOperation },
      ),
      this.websites.createIndex({ orgId: 1, status: 1, createdAt: -1, _id: -1 }),
      this.websiteDomains.createIndex(
        { hostname: 1 },
        {
          unique: true,
          name: indexes.verifiedHostname,
          partialFilterExpression: { status: 'verified' },
        },
      ),
      this.websiteDomains.createIndex(
        { orgId: 1, hostname: 1 },
        {
          unique: true,
          name: indexes.liveHostname,
          partialFilterExpression: { status: { $in: ['unverified', 'verified'] } },
        },
      ),
      this.websiteDomains.createIndex(
        { websiteId: 1, primary: 1 },
        {
          unique: true,
          name: indexes.livePrimary,
          partialFilterExpression: { primary: true, status: { $in: ['unverified', 'verified'] } },
        },
      ),
      this.websiteDomains.createIndex({ orgId: 1, websiteId: 1, status: 1, releasedAt: -1 }),
      this.domainVerifications.createIndex(
        { domainId: 1 },
        {
          unique: true,
          name: indexes.activeChallenge,
          partialFilterExpression: { state: 'active' },
        },
      ),
      this.domainVerifications.createIndex({ orgId: 1, websiteId: 1, createdAt: -1 }),
      this.websiteEnvironments.createIndex({ websiteId: 1, environment: 1 }, { unique: true }),
    ]);
  }

  async transaction<T>(operation: (session: ClientSession) => Promise<T>): Promise<T> {
    return this.client.withSession((session) =>
      session.withTransaction(() => operation(session), {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
      }),
    );
  }

  async onModuleDestroy() {
    await this.client.close();
  }
  async ping() {
    await this.db.command({ ping: 1 });
  }
}

@Global()
@Module({ providers: [Database], exports: [Database] })
export class DatabaseModule {}
