import { Injectable, type OnModuleInit } from '@nestjs/common';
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

/** Owns `sessions`, `sign_in_attempts`: their documents and indexes. */
@Injectable()
export class SessionsRepository implements OnModuleInit {
  constructor(private readonly database: Database) {}

  get sessions() {
    return this.database.collection<Session>('sessions');
  }
  get signInAttempts() {
    return this.database.collection<SignInAttempt>('sign_in_attempts');
  }

  /**
   * Declares the indexes on startup. Keep each definition exactly as it is: MongoDB refuses a
   * changed definition under the same name, and creates a second index under a new one.
   */
  async onModuleInit() {
    await this.database.connect();
    await Promise.all([
      this.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.sessions.createIndex({ userId: 1 }),
      this.signInAttempts.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ]);
  }
}
