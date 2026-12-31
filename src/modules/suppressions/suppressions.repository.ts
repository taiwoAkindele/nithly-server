import { Injectable } from '@nestjs/common';
import { Database } from '../../database/database.js';
import { type Scope, tenant } from '../../database/tenant-collection.js';

/**
 * Someone in one workspace asked not to receive marketing. Kept on its own, with no address: only
 * a digest of the workspace and the address, which answers "may we write to this address?" for
 * someone who already has the address. A digest of an address can still be guessed by whoever
 * holds the database, so it is treated as personal data.
 */
export type Suppression = {
  /** The digest, or, for one that only the safety ledger remembered, the ledger's own of it. */
  _id: string;
  orgId: string;
  at: Date;
  source: 'form' | 'dashboard' | 'request' | 'import';
  /** When this record last changed, for the safety ledger and to tell which of two is newer. */
  changedAt?: Date;
  /** They asked to be written to again. It stays for a while, so a restore finds out too. */
  lifted?: Date;
  /** Removed by MongoDB after this time. Only a lifted one has it. */
  purgeAt?: Date;
};

/** Owns `contact_suppressions`: its documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class SuppressionsRepository {
  constructor(private readonly database: Database) {}

  suppressions(scope: Scope) {
    return tenant(this.database.collection<Suppression>('contact_suppressions'), scope);
  }
}
