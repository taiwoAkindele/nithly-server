import { Injectable } from '@nestjs/common';
import { Database } from '../../database/database.js';
import { type Scope, tenant } from '../../database/tenant-collection.js';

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

/** Owns `invitations`, `invitation_history`: their documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class InvitationsRepository {
  constructor(private readonly database: Database) {}

  invitations(scope: Scope) {
    return tenant(this.database.collection<Invitation>('invitations'), scope);
  }
  invitationHistory(scope: Scope) {
    return tenant(this.database.collection<InvitationRecord>('invitation_history'), scope);
  }
}
