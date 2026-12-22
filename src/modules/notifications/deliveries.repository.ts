import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Database } from '../../database/database.js';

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

/** Owns `notification_deliveries`: their documents and indexes. */
@Injectable()
export class DeliveriesRepository implements OnModuleInit {
  constructor(private readonly database: Database) {}

  get notificationDeliveries() {
    return this.database.collection<NotificationDelivery>('notification_deliveries');
  }

  /**
   * Declares the indexes on startup. Keep each definition exactly as it is: MongoDB refuses a
   * changed definition under the same name, and creates a second index under a new one.
   */
  async onModuleInit() {
    await this.database.connect();
    await Promise.all([
      this.notificationDeliveries.createIndex({ orgId: 1, formId: 1, createdAt: -1 }),
      this.notificationDeliveries.createIndex({ submissionId: 1 }),
    ]);
  }
}
