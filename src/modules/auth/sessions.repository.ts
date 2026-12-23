import { Injectable } from '@nestjs/common';
import { Database } from '../../database/database.js';

export type Session = {
  _id: string;
  userId: string;
  expiresAt: Date;
  inviteHash?: string;
  passwordVersion?: string;
};
export type SignInAttempt = {
  _id: string;
  binding: string;
  verifier: string;
  nonce: string;
  expiresAt: Date;
  inviteHash?: string;
};

/** Owns `sessions`, `sign_in_attempts`: their documents. Indexes are created by migrations. */
@Injectable()
export class SessionsRepository {
  constructor(private readonly database: Database) {}

  get sessions() {
    return this.database.collection<Session>('sessions');
  }
  get signInAttempts() {
    return this.database.collection<SignInAttempt>('sign_in_attempts');
  }
}
