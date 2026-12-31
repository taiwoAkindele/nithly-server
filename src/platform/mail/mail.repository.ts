import { Injectable } from '@nestjs/common';
import { Database } from '../../database/database.js';
import type { MailErrorScope } from './mail.js';
import type { MailLimitValues } from './mail-limits.js';

/**
 * Who an email is for, most important first. They share one provider account, and when there
 * isn't room for all, the later ones wait. `account`: sign-in, verification and password links,
 * which someone is waiting for. `security`: invitations and checks of a reply address.
 * `notifications`: a team hearing about a response. `confirmations`: businesses' email to people
 * who responded, and its tests.
 */
export const mailStreams = ['account', 'security', 'notifications', 'confirmations'] as const;
export type MailStream = (typeof mailStreams)[number];

/** What became of one stream's email on one UTC day. Counts and codes, never addresses. */
export type MailDay = {
  _id: string;
  stream: MailStream;
  day: string;
  sent?: number;
  failed?: number;
  /** Failures since the last one that was accepted. */
  failedInARow?: number;
  /** `scope` is missing on one that an earlier server wrote. */
  lastFailure?: { code: string; scope?: MailErrorScope; at: Date };
  lastSentAt?: Date;
  expiresAt: Date;
};

/** What the provider account was used for in one UTC day (`2026-12-31`) or month (`2026-12`). */
export type MailUsage = {
  _id: string;
  /** Counted as each is allowed to go, by stream. */
  sent?: Partial<Record<MailStream, number>>;
  /** Used beyond what Nithly counted, by the provider's own account: other senders, other apps. */
  outside?: number;
  expiresAt: Date;
};
export type MailSettings = { _id: 'limits'; values: Partial<MailLimitValues> };

/** Owns `mail_days`, `mail_usage`, `mail_settings`: their documents. Indexes are created by migrations. */
@Injectable()
export class MailRepository {
  constructor(private readonly database: Database) {}

  get days() {
    return this.database.collection<MailDay>('mail_days');
  }
  get usage() {
    return this.database.collection<MailUsage>('mail_usage');
  }
  get settings() {
    return this.database.collection<MailSettings>('mail_settings');
  }
}
