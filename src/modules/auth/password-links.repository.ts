import { Injectable } from '@nestjs/common';
import { Database } from '../../database/database.js';

export type PasswordReset = {
  _id: string;
  digest: string;
  expiresAt: Date;
  refreshAfter: Date;
  userId?: string;
  passwordVersion?: string;
  inviteId?: string | null;
};
export type RegistrationLink = {
  _id: string;
  email: string;
  tokenHash: string;
  inviteId: string | null;
  expiresAt: Date;
  refreshAfter: Date;
};

/** Owns `password_codes`, `registration_links`: their documents. Indexes are created by migrations. */
@Injectable()
export class PasswordLinksRepository {
  constructor(private readonly database: Database) {}

  get passwordResets() {
    return this.database.collection<PasswordReset>('password_codes');
  }
  get registrationLinks() {
    return this.database.collection<RegistrationLink>('registration_links');
  }
}
