import { Injectable } from '@nestjs/common';
import { Database } from '../../database/database.js';

/**
 * Who an email of Nithly's own is for. `account`: sign-in, verification and invitations, which
 * someone is waiting for. `notifications`: a team hearing about a response.
 */
export type MailStream = 'account' | 'notifications';

/** What became of one stream's email on one UTC day. Counts and codes, never addresses. */
export type MailDay = {
  _id: string;
  stream: MailStream;
  day: string;
  sent?: number;
  failed?: number;
  /** Failures since the last one that was accepted. */
  failedInARow?: number;
  lastFailure?: { code: string; at: Date };
  expiresAt: Date;
};

/** Owns `mail_days`: its documents. Indexes are created by migrations. */
@Injectable()
export class MailRepository {
  constructor(private readonly database: Database) {}

  get days() {
    return this.database.collection<MailDay>('mail_days');
  }
}
