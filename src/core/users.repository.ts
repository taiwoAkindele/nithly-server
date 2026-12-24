import { Injectable } from '@nestjs/common';
import { Database } from '../database/database.js';

export type PasswordCredential = { salt: string; digest: string; version: string };
/** The versions of the Terms and Privacy Policy a person agreed to when creating the account. */
export type AccountAgreementRecord = {
  termsVersion: string;
  privacyVersion: string;
  acceptedAt: Date;
};

export type User = {
  _id: string;
  issuer: string;
  subject: string;
  email: string;
  emailVerifiedAt?: Date | null;
  /** Only the latest link can verify the current address. The proof itself is never stored. */
  emailVerification?: { digest: string; expiresAt: Date };
  firstName?: string;
  lastName?: string;
  /** The workspace the user last opened. Membership is rechecked on every read and write. */
  lastOrganizationId?: string;
  password?: PasswordCredential;
  /** Set when the account was created through sign-up or an invitation. */
  agreements?: AccountAgreementRecord;
};

/** Owns `users`: their documents. Indexes are created by migrations. */
@Injectable()
export class UsersRepository {
  constructor(private readonly database: Database) {}

  get users() {
    return this.database.collection<User>('users');
  }
}
