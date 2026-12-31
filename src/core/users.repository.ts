import { Injectable } from '@nestjs/common';
import { Database } from '../database/database.js';

export type PasswordCredential = { salt: string; digest: string; version: string };
/**
 * History only: the versions of Nithly's Terms and Privacy Policy an account agreed to at sign-up,
 * before legal agreements moved to business onboarding (2026-12-26). Kept, never written now.
 */
export type AccountAgreementRecord = {
  termsVersion: string;
  privacyVersion: string;
  acceptedAt: Date;
};

export type AccessHold = { at: Date; reference: string; verifiedAt?: Date };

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
  /** History only (see AccountAgreementRecord). */
  agreements?: AccountAgreementRecord;
  /**
   * After a restore that couldn't be shown to be complete: this owner can't sign in until support
   * has checked who they are, which `verifiedAt` says. A mailbox alone isn't proof then.
   */
  accessHold?: AccessHold;
};

export const isHeld = ({ accessHold }: Pick<User, 'accessHold'>) =>
  accessHold !== undefined && accessHold.verifiedAt === undefined;

/** Owns `users`: their documents. Indexes are created by migrations. */
@Injectable()
export class UsersRepository {
  constructor(private readonly database: Database) {}

  get users() {
    return this.database.collection<User>('users');
  }
}
