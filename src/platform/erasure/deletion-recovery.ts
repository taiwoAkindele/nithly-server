import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { Database } from '../../database/database.js';
import { systemScope } from '../access/scopes.js';
import type { AuditAction } from '../audit/audit.repository.js';
import { Recovery, type RecoveryContext, type RecoveryResult } from '../safety/recovery.js';
import { type DeletionFact, deletionKind } from './deletions.js';
import { type DeletionRequest, DeletionsRepository } from './deletions.repository.js';
import { Erasure } from './erasure.js';

const dayMs = 86_400_000;
const noTargets = { responses: [], contacts: [], consents: [], importRows: [], receipts: [] };
/** Recorded before each deletion was kept, these say that something was deleted, and not what. */
const countedOnly: ReadonlySet<AuditAction> = new Set<AuditAction>([
  'personal_data.deleted',
  'contact.erased',
]);

/**
 * After a restore: what was deleted since the backup is deleted again. Each deletion names its
 * records, and identifiers are never used twice, so whatever came after it is left alone, even
 * from the same person. All that the ledger holds is repeated, whenever it was: once a record is
 * gone, deleting it again does nothing.
 */
@Injectable()
export class DeletionRecovery implements OnModuleInit {
  constructor(
    private readonly repository: DeletionsRepository,
    private readonly erasure: Erasure,
    private readonly db: Database,
    private readonly recovery: Recovery,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    this.recovery.register({ name: 'deletions', reconcile: (context) => this.reconcile(context) });
  }

  private async repeat(
    id: string,
    orgId: string,
    { reason, targets }: Pick<DeletionFact, 'reason' | 'targets'>,
    at: Date,
  ) {
    const now = new Date();
    const done: DeletionRequest = {
      _id: id,
      orgId,
      state: 'reconciled',
      reason,
      targets,
      requestedAt: at,
      completedAt: now,
      attempts: 0,
      purgeAt: new Date(now.getTime() + this.config.safety.retentionDays * dayMs),
    };
    await this.db.transaction(async (session) => {
      await this.erasure.eraseTargets(session, systemScope(orgId, 'recovery'), targets, {
        now,
        reason,
      });
      await this.repository.requests.replaceOne({ _id: id }, done, { upsert: true, session });
    });
  }

  private async reconcile({ decided, all }: RecoveryContext): Promise<RecoveryResult> {
    let repeated = 0;
    for await (const { _id, orgId, at, data } of all(deletionKind)) {
      if (orgId) {
        await this.repeat(_id.slice(deletionKind.length + 1), orgId, data as DeletionFact, at);
        repeated += 1;
      }
    }
    // From before each deletion was kept: one response still has its identifier.
    const former = decided.filter(({ details }) => details['request'] === undefined);
    for (const { action, resource, orgId, at } of former) {
      if (action === 'submission.deleted' && orgId) {
        const targets = { ...noTargets, responses: [resource] };
        await this.repeat(`former-${resource}`, orgId, { reason: 'response_deleted', targets }, at);
        repeated += 1;
      }
    }
    const unknown = former.filter(
      ({ action, details }) =>
        countedOnly.has(action) || (action === 'contact.deleted' && !details['kept']),
    );
    return {
      done: { deletionsRepeated: repeated },
      ...(unknown.length > 0 && {
        unrepeated: unknown.length,
        review: {
          deletedSince: unknown.map(({ orgId, at }) => `${orgId ?? 'none'} ${at.toISOString()}`),
        },
      }),
    };
  }
}
