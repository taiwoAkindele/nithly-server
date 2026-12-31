import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Database } from '../../database/database.js';
import { crossTenant } from '../../platform/access/scopes.js';
import {
  latestBy,
  Recovery,
  type RecoveryContext,
  type RecoveryResult,
  resourcesOf,
} from '../../platform/safety/recovery.js';
import { activeKey, ApiKeyRecords } from './api-key-records.js';
import { ApiKeysRepository } from './api-keys.repository.js';

/** After a restore: keys revoked since are revoked again, and all of them if nobody can say. */
@Injectable()
export class ApiKeyRecovery implements OnModuleInit {
  constructor(
    private readonly keys: ApiKeysRepository,
    private readonly records: ApiKeyRecords,
    private readonly db: Database,
    private readonly recovery: Recovery,
  ) {}

  onModuleInit() {
    this.recovery.register({ name: 'apiKeys', reconcile: (context) => this.reconcile(context) });
  }

  private async reconcile({
    complete,
    decided,
    now,
    reference,
  }: RecoveryContext): Promise<RecoveryResult> {
    const archived = [...latestBy(decided, ['website.archived', 'website.restored'])]
      .filter(([, { action }]) => action === 'website.archived')
      .map(([websiteId]) => websiteId);
    const keys = this.keys.apiKeys(crossTenant('recovery'));
    const known = await keys
      .find({
        ...activeKey,
        ...(complete && {
          $or: [
            { _id: { $in: resourcesOf(decided, 'api_key.revoked') } },
            { websiteId: { $in: archived } },
          ],
        }),
      })
      .toArray();
    for (const key of known) {
      await this.db.transaction(async (session) => {
        await keys.updateOne(
          { _id: key._id, ...activeKey },
          { $set: { revokedAt: now, revokedBy: 'recovery' } },
          { session },
        );
        await this.records.record(session, key, 'recovery', reference, 'api_key.revoked');
      });
    }
    return { done: { keysRevoked: known.length } };
  }
}
