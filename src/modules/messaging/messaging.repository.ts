import { Injectable } from '@nestjs/common';
import type { DeliveryStatus, EmailSendingState } from '@nithly/contracts';
import { Database } from '../../database/database.js';
import { type Scope, tenant } from '../../database/tenant-collection.js';
import type { LimitName } from './email-limits.js';

/**
 * Earlier servers read `customer`, which is kept paused: after a rollback they send no customer
 * email, because they don't know who agreed to it or how to notice a restore. See migration 0016.
 */
export const settingsId = 'customer-2' as const;

/**
 * One email about one response. It holds no address, name or text: whoever sends it reads those
 * from the response and the workflow each time, and `recipient` says whether they are the same.
 */
export type EmailMessage = {
  /** Made from what asked for it, so there is one however often it is asked for. */
  _id: string;
  orgId: string;
  responseId: string;
  formId: string;
  /** Who asked, to tell them what became of it. */
  origin: { runId: string; actionId: string };
  /** What sent it, such as a workflow: the first thing stopped when its emails do harm. */
  sourceId?: string;
  /** A keyed digest of the address (see Recipients). */
  recipient: string;
  status: DeliveryStatus;
  /**
   * While `sending`: whether the provider may have it already. `in_flight`: an attempt began and
   * nothing is known of its end; `uncertain`: it ended without an answer.
   */
  handover?: 'in_flight' | 'uncertain';
  /** An earlier attempt ended without an answer. */
  unanswered?: true;
  reason?: string;
  attempts: number;
  occurredAt: Date;
  createdAt: Date;
  updatedAt: Date;
  sentAt?: Date;
  deliveredAt?: Date;
  problemAt?: Date;
  providerId?: string;
  purgeAt: Date;
};

/** Someone asked one workspace to stop these emails. It says nothing about marketing. */
export type EmailStop = {
  /** The workspace and the recipient's digest. */
  _id: string;
  orgId: string;
  at: Date;
  source: 'link' | 'complaint';
};

export type ReplyAddress = {
  _id: string;
  orgId: string;
  email: string;
  status: 'pending' | 'verified';
  /** Set when it is a member's own account address: it is theirs only while both stay true. */
  accountUserId?: string;
  /** The digest of the link's proof, while it waits for an answer. */
  proof?: string;
  expiresAt?: Date;
  createdBy: string;
  createdAt: Date;
  verifiedAt?: Date;
};

/** `by`: a member of staff, or `protection` when it happened by itself. */
export type Decision = { reason: string; at: Date; by: string; reference?: string };
/** A stopped workflow, and its form: another workflow on the same form is stopped with it. */
export type SourceHold = Decision & { formId?: string };
/** Counts as they were when support last looked, so what is settled isn't held against them. */
export type Reviewed = { day: string; emails: number; bounced: number; complained: number };

/** What one workspace may do with this kind of email. */
export type EmailWorkspace = {
  _id: string;
  orgId: string;
  /** Support's choice for this workspace; missing: whatever applies to everyone. */
  allowed?: boolean;
  dailyLimit?: number;
  hold?: Decision;
  reviewed?: Reviewed;
  /** When support last let it send again. Workflows stopped before then don't count against it. */
  releasedAt?: Date;
  /** When someone checked it after a backup was restored. */
  checkedAt?: Date;
  /** Workflows that were stopped on their own, by ID. */
  sources?: Record<string, { hold?: SourceHold; reviewed?: Reviewed }>;
  /** Set while any of them is stopped, so they can be found. */
  sourceHeldAt?: Date;
  /** Its first email, or the first after it was let back in: it counts as new for a while. */
  firstSentAt?: Date;
};

/** What applies to every workspace. One document. */
export type EmailSettings = {
  _id: typeof settingsId;
  /** `everyone`: all but those support doesn't allow. `selected`: only the ones it allows. */
  access: 'selected' | 'everyone';
  /** When support first turned it on, once everything it needs was in place. Before then: off. */
  started?: { at: Date; by: string; reference: string };
  paused?: Decision;
  reviewed?: Reviewed;
  dailyLimit?: number;
  monthlyLimit?: number;
  workspaceDailyLimit?: number;
  /** Other limits support chose. See email-limits.ts. */
  limits?: Partial<Record<LimitName, number>>;
  /**
   * The database was restored from a backup at this time. What happened before it may have been
   * emailed about already, with no record left, so nothing from before it is ever emailed about.
   */
  restoredAt?: Date;
  /** When every workspace was checked after that, together. */
  checkedAt?: Date;

  /** The provider's own quota was reached; nothing is offered to it until then. */
  quotaUntil?: Date;
  /** The provider refuses this account or its key. */
  refused?: { code: string; at: Date };
  /** When it accepted an email and hasn't reported anything since. */
  unreportedSince?: Date;
  /** The latest decisions, newest last. */
  history?: { action: string; at: Date; by: string; reference: string; value?: string }[];
};

/** An address the provider can't or may not deliver to, whoever writes to it. */
export type EmailSuppression = {
  /** The recipient's digest. */
  _id: string;
  /** `blocked`: support did, at the person's request or against abuse. */
  reason: 'bounced' | 'complained' | 'provider' | 'blocked';
  at: Date;
  /** When this was written here, whenever it happened: what the ledger copies by. */
  changedAt?: Date;
  /** It no longer applies. Kept a while, so that the ledger hears of it too. */
  lifted?: true;
  purgeAt?: Date;
};

/** What one address was sent in the last day, by whom, so many forms can't be turned on it. */
export type EmailRecipient = {
  _id: string;
  recent: { at: Date; orgId: string; formId: string }[];
  expiresAt: Date;
};

/**
 * Counts for one UTC day: of a workspace, of one workflow (`source:<id>`), or of everything
 * together (`platform`).
 */
export type EmailDay = {
  _id: string;
  owner: string;
  day: string;
  /** Emails to respondents, counted as they are allowed to go. */
  emails?: number;
  /** Tests and address checks: they use capacity too, but say nothing about respondents. */
  other?: number;
  delivered?: number;
  bounced?: number;
  complained?: number;
  expiresAt: Date;
};

/** A report from the provider that was dealt with. It is delivered at least once. */
export type EmailEvent = { _id: string; expiresAt: Date };

/** Leaves out what no longer applies. */
export const inForce = { lifted: { $exists: false } } as const;

export type SendingState = { state: EmailSendingState; reason: string | null };

/** Owns every `email_*` collection and `reply_addresses`: their documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class MessagingRepository {
  constructor(private readonly database: Database) {}

  messages(scope: Scope) {
    return tenant(this.database.collection<EmailMessage>('email_messages'), scope);
  }
  stops(scope: Scope) {
    return tenant(this.database.collection<EmailStop>('email_stops'), scope);
  }
  replyAddresses(scope: Scope) {
    return tenant(this.database.collection<ReplyAddress>('reply_addresses'), scope);
  }
  workspaces(scope: Scope) {
    return tenant(this.database.collection<EmailWorkspace>('email_workspaces'), scope);
  }
  get settings() {
    return this.database.collection<EmailSettings>('email_settings');
  }
  get suppressions() {
    return this.database.collection<EmailSuppression>('email_suppressions');
  }
  get recipients() {
    return this.database.collection<EmailRecipient>('email_recipients');
  }
  get days() {
    return this.database.collection<EmailDay>('email_days');
  }
  get events() {
    return this.database.collection<EmailEvent>('email_events');
  }
}
