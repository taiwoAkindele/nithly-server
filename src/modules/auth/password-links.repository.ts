import { Injectable, type OnModuleInit } from '@nestjs/common';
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

/** Owns `password_codes`, `registration_links`: their documents and indexes. */
@Injectable()
export class PasswordLinksRepository implements OnModuleInit {
  constructor(private readonly database: Database) {}

  get passwordResets() {
    return this.database.collection<PasswordReset>('password_codes');
  }
  get registrationLinks() {
    return this.database.collection<RegistrationLink>('registration_links');
  }

  /**
   * Declares the indexes on startup. Keep each definition exactly as it is: MongoDB refuses a
   * changed definition under the same name, and creates a second index under a new one.
   */
  async onModuleInit() {
    await this.database.connect();
    await Promise.all([
      this.passwordResets.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.passwordResets.createIndex({ digest: 1 }),
      this.registrationLinks.createIndex({ tokenHash: 1 }, { unique: true }),
      this.registrationLinks.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ]);
  }
}
