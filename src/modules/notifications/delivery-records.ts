import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import type { Scope } from '../../database/tenant-collection.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { Erasure } from '../../platform/erasure/erasure.js';
import { DeliveriesRepository } from './deliveries.repository.js';

/** What modules outside notifications may know and do about team email deliveries. */
@Injectable()
export class DeliveryRecords implements OnModuleInit {
  constructor(
    private readonly deliveriesRepository: DeliveriesRepository,
    private readonly erasure: Erasure,
  ) {}

  /** An erased response takes its team email delivery records with it. */
  onModuleInit() {
    this.erasure.register({
      name: 'notifications',
      collections: ['notification_deliveries'],
      eraseResponses: (session, scope, ids) => this.erase(scope, ids, session),
    });
  }

  /** Each delivery's status, for a page of responses. */
  statuses(scope: WorkspaceScope, submissionIds: string[]) {
    return this.deliveriesRepository
      .notificationDeliveries(scope)
      .find(
        { submissionId: { $in: submissionIds } },
        { projection: { submissionId: 1, status: 1 } },
      )
      .toArray();
  }

  /** The latest deliveries about one response. */
  latest(scope: WorkspaceScope, submissionId: string, limit: number) {
    return this.deliveriesRepository
      .notificationDeliveries(scope)
      .find({ submissionId }, { sort: { createdAt: -1, _id: 1 }, limit })
      .toArray();
  }

  /** Erases the delivery records of erased responses, inside the erasure's transaction. */
  async erase(scope: WorkspaceScope, submissionIds: string[], session: ClientSession) {
    await this.deliveriesRepository
      .notificationDeliveries(scope)
      .deleteMany({ submissionId: { $in: submissionIds } }, { session });
  }

  /**
   * Support cleanup: delivery records whose response no longer exists, a batch at a time in ID
   * order, so the scan is bounded and resumable. `exists` answers for the responses module.
   * With `apply`, each one is removed only if its response is still missing at that moment.
   */
  async sweepOrphans(
    scope: Scope,
    options: {
      apply: boolean;
      batch: number;
      exists: (submissionIds: string[]) => Promise<Set<string>>;
    },
  ) {
    const deliveries = this.deliveriesRepository.notificationDeliveries(scope);
    let found = 0;
    let removed = 0;
    let after = '';
    for (;;) {
      const page = await deliveries
        .find(
          { _id: { $gt: after } },
          { projection: { _id: 1, submissionId: 1 }, sort: { _id: 1 }, limit: options.batch },
        )
        .toArray();
      if (page.length === 0) {
        break;
      }
      after = page.at(-1)?._id ?? after;
      const existing = await options.exists([...new Set(page.map((row) => row.submissionId))]);
      const orphans = page.filter(({ submissionId }) => !existing.has(submissionId));
      found += orphans.length;
      if (options.apply) {
        for (const orphan of orphans) {
          if ((await options.exists([orphan.submissionId])).size === 0) {
            removed += (await deliveries.deleteOne({ _id: orphan._id })).deletedCount;
          }
        }
      }
    }
    return { found, removed };
  }
}
