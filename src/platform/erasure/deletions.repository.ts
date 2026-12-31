import { Injectable } from '@nestjs/common';
import { Database } from '../../database/database.js';
import type { AuditRecord } from '../audit/audit.service.js';

/** The request a deleted response came with, so the same request can't bring it back. */
export type DeletedReceipt = { key: string; responseId: string };
/** What a deletion removes, by identifier: nothing here says who it was about. */
export type DeletionTargets = {
  responses: string[];
  contacts: string[];
  consents: string[];
  importRows: string[];
  receipts: DeletedReceipt[];
};
export type DeletionReason = 'response_deleted' | 'person_erased';

/**
 * A deletion a member was allowed to ask for. `pending`: it is written down, and will be done
 * whatever happens to this server. `completed`: done. `reconciled`: done again after a backup was
 * put back.
 */
export type DeletionRequest = {
  _id: string;
  orgId: string;
  state: 'pending' | 'completed' | 'reconciled';
  /** What it is about, so asking twice while one is waiting makes one request. */
  about?: string;
  reason: DeletionReason;
  targets: DeletionTargets;
  /** What is recorded once it is done. */
  audit?: Pick<AuditRecord, 'actorUserId' | 'action' | 'resource' | 'requestId' | 'details'>;
  requestedAt: Date;
  completedAt?: Date;
  attempts: number;
  /** Removed by MongoDB after this time, once it is done. */
  purgeAt?: Date;
};

/** Owns `deletion_requests`: their documents. Indexes are created by migrations. */
@Injectable()
export class DeletionsRepository {
  constructor(private readonly database: Database) {}

  get requests() {
    return this.database.collection<DeletionRequest>('deletion_requests');
  }
}
