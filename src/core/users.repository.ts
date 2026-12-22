import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Database } from '../database/database.js';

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

/** Owns `users`: their documents and indexes. */
@Injectable()
export class UsersRepository implements OnModuleInit {
  constructor(private readonly database: Database) {}

  get users() {
    return this.database.collection<User>('users');
  }

  /**
   * Declares the indexes on startup. Keep each definition exactly as it is: MongoDB refuses a
   * changed definition under the same name, and creates a second index under a new one.
   */
  async onModuleInit() {
    await this.database.connect();
    await Promise.all([this.users.createIndex({ issuer: 1, subject: 1 }, { unique: true })]);
  }
}
