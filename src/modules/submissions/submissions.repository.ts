import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { FormDefinition } from '@nithly/contracts';
import { Database } from '../../database/database.js';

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

/** Owns `submissions`, `submission_receipts`, `submission_events`, `conversions`, `consent_records`: their documents and indexes. */
@Injectable()
export class SubmissionsRepository implements OnModuleInit {
  constructor(private readonly database: Database) {}

  get submissions() {
    return this.database.collection<Submission>('submissions');
  }
  get submissionReceipts() {
    return this.database.collection<SubmissionReceipt>('submission_receipts');
  }
  get submissionEvents() {
    return this.database.collection<SubmissionEvent>('submission_events');
  }
  get conversions() {
    return this.database.collection<Conversion>('conversions');
  }
  get consentRecords() {
    return this.database.collection<ConsentRecord>('consent_records');
  }

  /**
   * Declares the indexes on startup. Keep each definition exactly as it is: MongoDB refuses a
   * changed definition under the same name, and creates a second index under a new one.
   */
  async onModuleInit() {
    await this.database.connect();
    await Promise.all([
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
      this.conversions.createIndex({ orgId: 1, websiteId: 1, status: 1, occurredAt: -1 }),
      this.consentRecords.createIndex({ submissionId: 1 }, { unique: true }),
      this.consentRecords.createIndex(
        { orgId: 1, email: 1, createdAt: -1 },
        { partialFilterExpression: { email: { $exists: true } } },
      ),
    ]);
  }
}
