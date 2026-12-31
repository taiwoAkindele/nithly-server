import { Injectable } from '@nestjs/common';
import type { AnswerValue, FormDefinition } from '@nithly/contracts';
import type { Attribution } from '../analytics/index.js';
import { Database } from '../../database/database.js';
import { type Scope, tenant } from '../../database/tenant-collection.js';

/** An answer by field identifier: text, a number, an option identifier or several. */
export type { AnswerValue };
export type SubmissionSource = 'hosted' | 'embed' | 'test' | 'api';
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
  /**
   * The person asked for an email confirming this response, on the form or, as the business says,
   * on its own page. It permits that one email and nothing else.
   */
  confirmationRequested?: true;
  receivedAt: Date;
  /** Retention starts at receipt. The retention job erases the record after this time. */
  retainUntil: Date;
  /** The last time a member marked it spam or not spam, and who. */
  reviewedAt?: Date;
  reviewedBy?: string;
  /** +1 by the contacts sync, as a lock: erasing the response at the same time conflicts. */
  contactSequence?: number;
  /**
   * +1 by every step of an automation run about it, as a lock. Missing: no server that knows
   * workflows has looked at it yet.
   */
  automationSequence?: number;
  /** +1 by every member's change, as a lock, so two changes at once can't both apply. */
  reviewSequence?: number;
  /** Processing restricted at the person's request: kept, but not exported, notified or corrected. */
  restrictedAt?: Date;
  restrictedBy?: string;
  /** Answers a member corrected: which question, when and by whom. Never the old value. */
  corrections?: SubmissionCorrection[];
  /** Where it came from, kept for its conversion: channels, tags and pages, no identifiers. */
  attribution?: Attribution;
  /** It was linked to the visit it was sent in; the link itself is analytics' own, and may be gone. */
  visitLinked?: true;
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
/** In place of the digest of answers that were erased: the attempt was handled, and that is all. */
export const erasedFingerprint = 'erased';
/** A conversion is a server-confirmed outcome; this slice records form submissions only. */
export type Conversion = {
  _id: string;
  orgId: string;
  websiteId: string;
  formId: string;
  submissionId: string;
  type: 'form_submission';
  /** Where its response came in. Missing on conversions counted before it was kept. */
  source?: ConversionSource;
  /** Where the visitor came from, under both models; missing before attribution existed. */
  attribution?: Attribution;
  /**
   * Whether its response was the first from a new contact or came from someone already known.
   * `unknown`: earlier records are gone, so nobody can say. Missing: it belongs to no contact, or
   * hasn't been looked at yet. It says nothing about who the contact is.
   */
  contact?: ContactMark;
  /**
   * Whether its visit counts it: `none` when the visit is gone. Missing on one from a visit
   * means a server that didn't link the two wrote it, so that visit can't be relied on.
   */
  visitOutcome?: 'counted' | 'uncounted' | 'none';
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
export type ContactMark = 'new' | 'existing' | 'unknown';
/** A production response's entry point. Tests never become conversions. */
export type ConversionSource = Exclude<SubmissionSource, 'test'>;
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
  channel: 'form' | 'dashboard' | 'request' | 'api' | 'import';
  /** The workspace member who recorded a change on the person's behalf. */
  recordedBy?: string;
};
/** Evidence of marketing consent: what was asked, exactly, and every change since. */
export type ConsentRecord = {
  _id: string;
  orgId: string;
  /** The form that asked. Missing when the business recorded the consent itself. */
  websiteId?: string;
  formId?: string;
  submissionId?: string;
  versionId?: string;
  /** The contact it is about, once there is one: it then outlives its response. */
  contactId?: string;
  /** When its response was deleted; the consent, or its withdrawal, still stands. */
  responseDeletedAt?: Date;
  /** Recorded by a member or an import, with how the business knows. Missing: a form. */
  source?: 'member' | 'import';
  note?: string;
  purpose: string;
  /** The exact wording shown, and a digest of it, to compare versions. */
  wording?: string;
  wordingDigest?: string;
  /** A digest of the form's privacy notice, on records made before forms stopped having one. */
  noticeDigest?: string;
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

/** Owns `submissions`, `submission_receipts`, `submission_events`, `conversions`, `consent_records`: their documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class SubmissionsRepository {
  constructor(private readonly database: Database) {}

  submissions(scope: Scope) {
    return tenant(this.database.collection<Submission>('submissions'), scope);
  }
  get submissionReceipts() {
    return this.database.collection<SubmissionReceipt>('submission_receipts');
  }
  submissionEvents(scope: Scope) {
    return tenant(this.database.collection<SubmissionEvent>('submission_events'), scope);
  }
  conversions(scope: Scope) {
    return tenant(this.database.collection<Conversion>('conversions'), scope);
  }
  consentRecords(scope: Scope) {
    return tenant(this.database.collection<ConsentRecord>('consent_records'), scope);
  }
}
