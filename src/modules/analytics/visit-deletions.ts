import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { Database } from '../../database/database.js';
import { crossTenant, systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { describeError, Logger } from '../../platform/logging/logger.js';
import { Continuity } from '../../platform/safety/continuity.js';
import { LedgerCopy } from '../../platform/safety/ledger-copy.js';
import { LedgerRepository } from '../../platform/safety/ledger.repository.js';
import {
  Recovery,
  type RecoveryContext,
  type RecoveryResult,
} from '../../platform/safety/recovery.js';
import { SafetyHealth } from '../../platform/safety/safety-health.js';
import { type AnalyticsDeletionKey, AnalyticsRepository } from './analytics.repository.js';
import { ClosedVisits } from './closed-visits.js';

/** What a visitor's deletion is in the ledger: the digest of the random key that asked for it. */
const visitDeletionKind = 'visit_deletion';
const digestOf = (factId: string) => factId.slice(visitDeletionKind.length + 1);

/** Releases before consented visits don't know these, and can't repeat them: see `safetyLevel`. */
const repeatsLevel = 3;

const sweepEveryMs = 10_000;
/** Younger than this, the request that asked for it is probably still finishing it. */
const settleMs = 15_000;
const waitingTooLongMs = 5 * 60_000;
const perSweep = 50;
/** How many of the latest deletions are compared before this process trusts the database. */
const compared = 50;

type Visitor = Pick<
  AnalyticsDeletionKey,
  '_id' | 'orgId' | 'websiteId' | 'environmentId' | 'visitorId' | 'requestedAt'
>;

/**
 * Deletes a visitor's past analytics for good, by the credential their browser holds.
 *
 * 1. The credential is marked, and the visitor closed, so nothing can be added to them any more.
 * 2. It is written to the safety ledger, which waits until it is durable.
 * 3. The visits, page views and the credential are deleted.
 *
 * Only then is it confirmed. The browser keeps its credential and asks again until it is; if it
 * never comes back, a server finishes what was marked. Responses, conversions and daily counts
 * hold no reference to a visitor, and stay.
 */
@Injectable()
export class VisitDeletions implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> | undefined;

  constructor(
    private readonly analytics: AnalyticsRepository,
    private readonly closed: ClosedVisits,
    private readonly db: Database,
    private readonly continuity: Continuity,
    private readonly ledger: LedgerRepository,
    private readonly copy: LedgerCopy,
    private readonly recovery: Recovery,
    private readonly health: SafetyHealth,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    this.recovery.register({
      name: 'visitDeletions',
      reconcile: (context) => this.reconcile(context),
    });
    this.continuity.registerFactCheck((since) => this.remembered(since));
    this.health.register(async (now) => {
      const waiting = await this.analytics
        .deletionKeys(crossTenant('visit_deletion'))
        .findOne(
          { requestedAt: { $lt: new Date(now.getTime() - waitingTooLongMs) } },
          { projection: { _id: 1 } },
        );
      return waiting ? 'deletions_waiting' : null;
    });
  }

  onApplicationBootstrap() {
    if (this.config.jobs.runner && this.config.safety.watch) {
      this.timer = setInterval(() => void this.sweep().catch(() => undefined), sweepEveryMs);
      this.timer.unref();
    }
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** Throws unless what the credential covers is gone and stays gone. */
  async request(
    scope: WorkspaceScope,
    target: { orgId: string; websiteId: string; environmentId: string },
    digest: string,
    now: Date,
  ) {
    // Closed first, whether it is known or not: the message that would register it may be late.
    await this.closed.close(scope, target, [digest], now);
    const { environmentId } = target;
    const visitor = await this.analytics
      .deletionKeys(scope)
      .findOneAndUpdate(
        { _id: digest, environmentId },
        [{ $set: { requestedAt: { $ifNull: ['$requestedAt', now] } } }],
        { returnDocument: 'after' },
      );
    // Used already, invented, or another website's: there is nothing to delete.
    if (visitor) {
      await this.closed.close(scope, target, [visitor.visitorId], now);
      await this.finish(scope, visitor);
    }
  }

  private async finish(scope: WorkspaceScope, visitor: Visitor) {
    try {
      await this.copy.keep(
        {
          _id: `${visitDeletionKind}:${visitor._id}`,
          kind: visitDeletionKind,
          orgId: visitor.orgId,
          at: visitor.requestedAt ?? new Date(),
          data: { environmentId: visitor.environmentId },
        },
        { recoveryLevel: repeatsLevel },
      );
      await this.erase(scope, visitor);
    } catch (error) {
      this.logger.warn({
        event: 'deletion_waiting',
        workspaceId: visitor.orgId,
        resourceType: 'visitor',
        ...describeError(error),
      });
      throw error;
    }
  }

  /**
   * Deletes visits together with what linked responses to them. A response arriving, or being
   * reviewed, at the same moment writes the visit too, so one of the two waits for the other.
   */
  private async erase(
    scope: WorkspaceScope,
    { environmentId, visitorId }: Pick<Visitor, 'environmentId' | 'visitorId'>,
  ) {
    const own = { environmentId, visitorId };
    await this.analytics.pageViews(scope).deleteMany(own);
    const sessions = this.analytics.sessions(scope);
    await this.db.transaction(async (session) => {
      const visits = await sessions.find(own, { session, projection: { _id: 1 } }).toArray();
      const visitIds = visits.map(({ _id }) => _id);
      await sessions.deleteMany({ _id: { $in: visitIds } }, { session });
      await this.analytics.outcomes(scope).deleteMany({ visitId: { $in: visitIds } }, { session });
    });
    // Last, so a failure part-way leaves the credential to try again.
    await this.analytics.deletionKeys(scope).deleteMany(own);
  }

  /** Finishes what waits, oldest first. Tests pass a time. */
  sweep(now = new Date()) {
    this.sweeping ??= this.finishWaiting(now).finally(() => {
      this.sweeping = undefined;
    });
    return this.sweeping;
  }

  private async finishWaiting(now: Date) {
    if (await this.continuity.locked()) {
      return;
    }
    const waiting = await this.analytics
      .deletionKeys(crossTenant('visit_deletion'))
      .find(
        { requestedAt: { $lt: new Date(now.getTime() - settleMs) } },
        { sort: { requestedAt: 1 }, limit: perSweep },
      )
      .toArray();
    for (const visitor of waiting) {
      try {
        await this.finish(systemScope(visitor.orgId, 'deletion'), visitor);
        this.logger.info({ event: 'deletion_finished', workspaceId: visitor.orgId });
      } catch {
        // Already in the log. The ledger is away for all of them, or it is one visitor's trouble.
      }
    }
  }

  /** Whether the latest deletions in the ledger were done in this database. */
  private async remembered(since: Date) {
    const latest = await this.ledger.facts
      .find(
        { kind: visitDeletionKind, at: { $gte: since } },
        { sort: { at: -1 }, limit: compared, projection: { _id: 1 } },
      )
      .toArray();
    // One that is still marked is waiting here. One that isn't marked was never asked for here.
    const undone = await this.analytics.deletionKeys(crossTenant('recovery')).findOne(
      {
        _id: { $in: latest.map(({ _id }) => digestOf(_id)) },
        requestedAt: { $exists: false },
      },
      { projection: { _id: 1 }, readConcern: { level: 'majority' } },
    );
    return undone === null;
  }

  /** After a restore: visitors who had their analytics deleted since the backup are deleted again. */
  private async reconcile({ all }: RecoveryContext): Promise<RecoveryResult> {
    let repeated = 0;
    for await (const { _id, orgId } of all(visitDeletionKind)) {
      if (!orgId) {
        continue;
      }
      const scope = systemScope(orgId, 'recovery');
      const visitor = await this.analytics.deletionKeys(scope).findOne({ _id: digestOf(_id) });
      if (visitor) {
        await this.closed.close(scope, visitor, [visitor._id, visitor.visitorId]);
        await this.erase(scope, visitor);
        repeated += 1;
      }
    }
    return { done: { visitorsDeletedAgain: repeated } };
  }
}
