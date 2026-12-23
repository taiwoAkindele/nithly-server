import { Injectable } from '@nestjs/common';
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

/** Owns `users`: their documents. Indexes are created by migrations. */
@Injectable()
export class UsersRepository {
  constructor(private readonly database: Database) {}

  get users() {
    return this.database.collection<User>('users');
  }
}
