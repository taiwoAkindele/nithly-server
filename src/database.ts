import {
  Global,
  Inject,
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { MongoClient, MongoServerError, type ClientSession, type Db } from 'mongodb';
import type { FormDefinition, FormDraft, WorkspacePrivacy } from '@nithly/contracts';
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
  /**
   * Nithly's approval to take real responses, given by support (pnpm support:approve-collection).
   * Absent: production intake stays closed, whatever else is ready.
   */
  collectionApproval?: { approvedAt: Date; operator: string; reference: string };
  /** Written by every production intake and every change of approval, so they serialize. */
  intakeSequence?: number;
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
  | 'website.restored'
  | 'form.created'
  | 'form.renamed'
  | 'form.published'
  | 'form.closed'
  | 'form.reopened'
  | 'form.archived'
  | 'form.restored'
  | 'form.notifications_changed'
  | 'submission.marked_spam'
  | 'submission.marked_not_spam'
  | 'submissions.exported'
  | 'submission.corrected'
  | 'submission.restricted'
  | 'submission.unrestricted'
  | 'submission.deleted'
  | 'consent.withdrawn'
  | 'personal_data.exported'
  | 'personal_data.deleted'
  | 'submissions.expired'
  | 'privacy.details_changed'
  | 'privacy.retention_changed'
  | 'workspace.collection_approved'
  | 'workspace.collection_revoked';
export type AuditResource = {
  type: 'account' | 'workspace' | 'invitation' | 'membership' | 'website' | 'form' | 'submission';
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

export type FormStatus = 'draft' | 'live' | 'closed' | 'archived';
/** A form and its editable draft. Published versions live in `form_versions` and never change. */
export type Form = {
  _id: string;
  orgId: string;
  websiteId: string;
  /** A public identifier for hosted and embedded pages. Not a credential. */
  publicId: string;
  name: string;
  status: FormStatus;
  /** The draft being edited. It may be incomplete until it is published or tested. */
  draft: FormDraft;
  /** +1 on every draft edit, so publishing publishes exactly what was previewed. */
  draftRevision: number;
  /** +1 on every change to the form. */
  revision: number;
  currentVersionId?: string;
  currentVersion?: number;
  /**
   * +1 by every accepted submission, inside its transaction. Closing, archiving or publishing
   * also writes this document, so a submission racing one of them conflicts and is checked again.
   */
  intakeSequence?: number;
  /** +1 by every dashboard change, as a lock; never shown to editors. */
  lockSequence?: number;
  /** Members emailed about each new response. Checked again when each email is sent. */
  notifyUserIds?: string[];
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  archivedAt?: Date;
  /** Idempotent create: the caller's key, and a digest of what was asked for with it. */
  operationId: string;
  requestDigest: string;
};
export type FormVersion = {
  _id: string;
  orgId: string;
  websiteId: string;
  formId: string;
  version: number;
  definition: FormDefinition;
  publishedBy: string;
  publishedAt: Date;
  /** When a newer version replaced it. Attempts started before then are still accepted. */
  retiredAt?: Date;
};
/** An answer by field identifier: text, a number, an option identifier or several. */
export type AnswerValue = string | number | string[];
export type SubmissionSource = 'hosted' | 'embed' | 'test';
/** Weak signals alone never make a submission spam; see the classification policy. */
export type SpamSignal = 'honeypot' | 'too_fast' | 'burst';
export type Submission = {
  _id: string;
  orgId: string;
  websiteId: string;
  formId: string;
  environment: 'production' | 'development';
  source: SubmissionSource;
  /** The published version answered. Absent for a test of the draft. */
  versionId?: string;
  version?: number;
  /** For a test of the draft: the draft as it was, so the answers can always be read. */
  draftSnapshot?: { draftRevision: number; definition: FormDefinition };
  answers: Record<string, AnswerValue>;
  /** The designated email answer, lower-cased, for search and data requests. */
  email?: string;
  status: 'accepted' | 'spam';
  signals: SpamSignal[];
  /** Whether marketing consent was given, when the form asked for it. */
  marketingConsent?: 'given' | 'not_given';
  receivedAt: Date;
  /** Retention starts at receipt. The retention job erases the record after this time. */
  retainUntil: Date;
  /** The last time a member marked it spam or not spam, and who. */
  reviewedAt?: Date;
  reviewedBy?: string;
  /** +1 by every member's change, as a lock, so two changes at once can't both apply. */
  reviewSequence?: number;
  /** Processing restricted at the person's request: kept, but not exported, notified or corrected. */
  restrictedAt?: Date;
  restrictedBy?: string;
  /** Answers a member corrected: which question, when and by whom. Never the old value. */
  corrections?: SubmissionCorrection[];
};
export type SubmissionCorrection = { fieldId: string; at: Date; by: string };
/**
 * A record that an attempt was already handled, so a retry gets the same answer. Holds no
 * personal data: the key and fingerprint are digests.
 */
export type SubmissionReceipt = {
  _id: string;
  formId: string;
  fingerprint: string;
  submissionId: string;
  status: Submission['status'];
  createdAt: Date;
  expiresAt: Date;
};
/** A conversion is a server-confirmed outcome; this slice records form submissions only. */
export type Conversion = {
  _id: string;
  orgId: string;
  websiteId: string;
  formId: string;
  submissionId: string;
  type: 'form_submission';
  status: 'counted' | 'voided';
  occurredAt: Date;
  updatedAt: Date;
  voidedAt?: Date;
  voidReason?: ConversionReason;
  /** Every change after it was first counted, newest last. */
  history?: ConversionChange[];
  /**
   * When its response was deleted at the person's request. The conversion still counts, so past
   * reports don't change, but nothing personal is left behind it.
   */
  responseDeletedAt?: Date;
};
export type ConversionReason = 'marked_spam' | 'marked_not_spam';
export type ConversionChange = {
  status: Conversion['status'];
  at: Date;
  reason: ConversionReason;
  actorUserId: string;
};
export type NotificationStatus = 'pending' | 'sent' | 'failed' | 'skipped' | 'uncertain';
/**
 * One email about one response to one member. Its id is derived from both, so it is created once
 * and serves as the provider's idempotency key. No address is stored: it is looked up when sent.
 */
export type NotificationDelivery = {
  _id: string;
  orgId: string;
  formId: string;
  submissionId: string;
  userId: string;
  test: boolean;
  status: NotificationStatus;
  attempts: number;
  /** A short code such as `timeout` or `no_access`; never a provider message or personal data. */
  reason?: string;
  providerMessageId?: string;
  createdAt: Date;
  updatedAt: Date;
  sentAt?: Date;
};
export type ConsentChange = {
  status: 'given' | 'withdrawn';
  at: Date;
  channel: 'form' | 'dashboard' | 'request';
  /** The workspace member who recorded a change on the person's behalf. */
  recordedBy?: string;
};
/** Evidence of marketing consent: what was asked, exactly, and every change since. */
export type ConsentRecord = {
  _id: string;
  orgId: string;
  websiteId: string;
  formId: string;
  submissionId: string;
  versionId?: string;
  purpose: string;
  /** The exact wording shown, and a digest of it and the notice, to compare versions. */
  wording: string;
  wordingDigest: string;
  noticeDigest: string;
  email?: string;
  status: ConsentChange['status'];
  history: ConsentChange[];
  createdAt: Date;
  updatedAt: Date;
};
export type SubmissionEventType =
  | 'received'
  | 'marked_spam'
  | 'marked_not_spam'
  | 'corrected'
  | 'restricted'
  | 'unrestricted'
  | 'consent_withdrawn';
/** What happened to a submission, without its answers. */
export type SubmissionEvent = {
  _id: string;
  orgId: string;
  submissionId: string;
  type: SubmissionEventType;
  at: Date;
  actorUserId?: string;
  details?: Record<string, string | number | boolean>;
};
/**
 * A download a member asked for: the code itself is never stored, only its digest. It can be
 * used once, by that member, within a minute.
 */
export type ExportTicket = {
  _id: string;
  orgId: string;
  userId: string;
  createdAt: Date;
  expiresAt: Date;
} & (
  | {
      kind?: 'responses';
      formId: string;
      filter: {
        environment: Submission['environment'];
        status: Submission['status'];
        from: Date;
        to: Date;
      };
    }
  | {
      /** One person's records, by identifier: the address itself is never stored. */
      kind: 'person';
      submissionIds: string[];
    }
);
export type PrivacySettings = WorkspacePrivacy & {
  _id: string;
  orgId: string;
  revision: number;
  updatedBy: string;
  updatedAt: Date;
  /** Written by every production intake, so a change to these settings conflicts with it. */
  intakeSequence?: number;
  /** Written by every save, so two saves serialize. */
  lockSequence?: number;
};

/** Index names that callers map duplicate-key errors from. */
export const indexes = {
  websiteOperation: 'website_operation',
  liveHostname: 'live_hostname_per_workspace',
  verifiedHostname: 'verified_hostname',
  livePrimary: 'live_primary_per_website',
  activeChallenge: 'active_challenge_per_domain',
  jobKey: 'job_key',
  formPublicId: 'form_public_id',
  formVersion: 'form_version',
  formOperation: 'form_operation',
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
  get jobs() {
    return this.db.collection<Job>('jobs');
  }
  get jobAttempts() {
    return this.db.collection<JobAttempt>('job_attempts');
  }

  get forms() {
    return this.db.collection<Form>('forms');
  }
  get formVersions() {
    return this.db.collection<FormVersion>('form_versions');
  }
  get submissions() {
    return this.db.collection<Submission>('submissions');
  }
  get submissionReceipts() {
    return this.db.collection<SubmissionReceipt>('submission_receipts');
  }
  get submissionEvents() {
    return this.db.collection<SubmissionEvent>('submission_events');
  }
  get conversions() {
    return this.db.collection<Conversion>('conversions');
  }
  get notificationDeliveries() {
    return this.db.collection<NotificationDelivery>('notification_deliveries');
  }
  get consentRecords() {
    return this.db.collection<ConsentRecord>('consent_records');
  }
  get privacySettings() {
    return this.db.collection<PrivacySettings>('privacy_settings');
  }
  get exportTickets() {
    return this.db.collection<ExportTicket>('export_tickets');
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
      this.jobs.createIndex({ key: 1 }, { unique: true, name: indexes.jobKey }),
      this.jobs.createIndex({ status: 1, type: 1, nextRunAt: 1 }),
      this.jobs.createIndex({ status: 1, type: 1, 'lease.until': 1 }),
      this.jobs.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
      this.jobAttempts.createIndex({ jobId: 1, startedAt: 1 }),
      this.jobAttempts.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
      this.forms.createIndex({ publicId: 1 }, { unique: true, name: indexes.formPublicId }),
      this.forms.createIndex(
        { orgId: 1, createdBy: 1, operationId: 1 },
        { unique: true, name: indexes.formOperation },
      ),
      this.forms.createIndex({ orgId: 1, websiteId: 1, status: 1, updatedAt: -1, _id: -1 }),
      this.forms.createIndex({ orgId: 1, status: 1, updatedAt: -1, _id: -1 }),
      this.formVersions.createIndex(
        { formId: 1, version: 1 },
        { unique: true, name: indexes.formVersion },
      ),
      this.submissions.createIndex({
        orgId: 1,
        formId: 1,
        environment: 1,
        status: 1,
        receivedAt: -1,
        _id: -1,
      }),
      this.submissions.createIndex({
        orgId: 1,
        websiteId: 1,
        environment: 1,
        receivedAt: -1,
        _id: -1,
      }),
      this.submissions.createIndex(
        { orgId: 1, email: 1, receivedAt: -1 },
        { partialFilterExpression: { email: { $exists: true } } },
      ),
      this.submissions.createIndex({ retainUntil: 1 }),
      this.submissionReceipts.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.submissionReceipts.createIndex({ submissionId: 1 }),
      this.submissionEvents.createIndex({ orgId: 1, submissionId: 1, at: 1 }),
      this.conversions.createIndex({ submissionId: 1 }, { unique: true }),
      this.notificationDeliveries.createIndex({ orgId: 1, formId: 1, createdAt: -1 }),
      this.notificationDeliveries.createIndex({ submissionId: 1 }),
      this.conversions.createIndex({ orgId: 1, websiteId: 1, status: 1, occurredAt: -1 }),
      this.consentRecords.createIndex({ submissionId: 1 }, { unique: true }),
      this.consentRecords.createIndex(
        { orgId: 1, email: 1, createdAt: -1 },
        { partialFilterExpression: { email: { $exists: true } } },
      ),
      this.privacySettings.createIndex({ orgId: 1 }, { unique: true }),
      this.exportTickets.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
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
