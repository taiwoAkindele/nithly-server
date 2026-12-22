import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Database } from '../../database/database.js';

export type Invitation = {
  _id: string;
  orgId: string;
  email: string;
  tokenHash: string;
  responseTokenHash?: string;
  pendingResponseTokenHash?: string;
  expiresAt: Date;
};
export type InvitationRecord = {
  _id: string;
  orgId: string;
  email: string;
  state: 'pending' | 'accepted' | 'rejected' | 'cancelled';
  expiresAt: Date;
  purgeAt: Date;
  invitedBy?: string;
  sentAt?: Date;
  delivery?: 'sending' | 'sent' | 'failed';
  deliveryAttemptId?: string;
  deliveryStartedAt?: Date;
};

/** Owns `invitations`, `invitation_history`: their documents and indexes. */
@Injectable()
export class InvitationsRepository implements OnModuleInit {
  constructor(private readonly database: Database) {}

  get invitations() {
    return this.database.collection<Invitation>('invitations');
  }
  get invitationHistory() {
    return this.database.collection<InvitationRecord>('invitation_history');
  }

  /**
   * Declares the indexes on startup. Keep each definition exactly as it is: MongoDB refuses a
   * changed definition under the same name, and creates a second index under a new one.
   */
  async onModuleInit() {
    await this.database.connect();
    await Promise.all([
      this.invitations.createIndex({ orgId: 1, email: 1 }, { unique: true }),
      this.invitations.createIndex({ tokenHash: 1 }, { unique: true }),
      this.invitations.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.invitationHistory.createIndex({ orgId: 1 }),
      this.invitationHistory.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
    ]);
  }
}
