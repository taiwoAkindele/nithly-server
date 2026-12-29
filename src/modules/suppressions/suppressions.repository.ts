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
  /** The digest. */
  _id: string;
  orgId: string;
  at: Date;
  source: 'form' | 'dashboard' | 'request' | 'import';
};

/** Owns `contact_suppressions`: its documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class SuppressionsRepository {
  constructor(private readonly database: Database) {}

  suppressions(scope: Scope) {
    return tenant(this.database.collection<Suppression>('contact_suppressions'), scope);
  }
}
