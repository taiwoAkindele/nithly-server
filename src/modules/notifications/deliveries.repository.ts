import { Injectable } from '@nestjs/common';
import { Database } from '../../database/database.js';
import { type Scope, tenant } from '../../database/tenant-collection.js';

export type NotificationStatus = 'pending' | 'sent' | 'failed' | 'skipped' | 'uncertain';
/**
 * One email about one response to one member. Its id is derived from both, so it is created once
 * and serves as the provider's idempotency key. No address is stored: it is looked up when sent.
 */
export type NotificationDelivery = {
  _id: string;
  orgId: string;
  formId: string;
  submissionId: string;
  userId: string;
  test: boolean;
  status: NotificationStatus;
  attempts: number;
  /** A short code such as `timeout` or `no_access`; never a provider message or personal data. */
  reason?: string;
  providerMessageId?: string;
  createdAt: Date;
  updatedAt: Date;
  sentAt?: Date;
};

/** Owns `notification_deliveries`: their documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class DeliveriesRepository {
  constructor(private readonly database: Database) {}

  notificationDeliveries(scope: Scope) {
    return tenant(this.database.collection<NotificationDelivery>('notification_deliveries'), scope);
  }
}
