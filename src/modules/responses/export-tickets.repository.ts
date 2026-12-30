import { Injectable } from '@nestjs/common';
import { Database } from '../../database/database.js';
import { type Scope, tenant } from '../../database/tenant-collection.js';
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
      contactId?: string;
    }
  | {
      /** Contacts, by identifier, in the order chosen. */
      kind: 'contacts';
      contactIds: string[];
    }
  | {
      /** Campaigns, by identifier, in the order chosen. */
      kind: 'campaigns';
      campaignIds: string[];
    }
);

/** Owns `export_tickets`: their documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class ExportTicketsRepository {
  constructor(private readonly database: Database) {}

  exportTickets(scope: Scope) {
    return tenant(this.database.collection<ExportTicket>('export_tickets'), scope);
  }
}
