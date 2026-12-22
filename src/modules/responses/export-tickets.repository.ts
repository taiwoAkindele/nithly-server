import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Database } from '../../database/database.js';
import type { Submission } from '../submissions/submissions.repository.js';

/**
 * A download a member asked for: the code itself is never stored, only its digest. It can be
 * used once, by that member, within a minute.
 */
export type ExportTicket = {
  _id: string;
  orgId: string;
  userId: string;
  createdAt: Date;
  expiresAt: Date;
} & (
  | {
      kind?: 'responses';
      formId: string;
      filter: {
        environment: Submission['environment'];
        status: Submission['status'];
        from: Date;
        to: Date;
      };
    }
  | {
      /** One person's records, by identifier: the address itself is never stored. */
      kind: 'person';
      submissionIds: string[];
    }
);

/** Owns `export_tickets`: their documents and indexes. */
@Injectable()
export class ExportTicketsRepository implements OnModuleInit {
  constructor(private readonly database: Database) {}

  get exportTickets() {
    return this.database.collection<ExportTicket>('export_tickets');
  }

  /**
   * Declares the indexes on startup. Keep each definition exactly as it is: MongoDB refuses a
   * changed definition under the same name, and creates a second index under a new one.
   */
  async onModuleInit() {
    await this.database.connect();
    await Promise.all([
      this.exportTickets.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ]);
  }
}
