import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { ApiException } from '../../common/http.js';
import { type Config, CONFIG } from '../../config/config.js';
import { Database, duplicateKey } from '../../database/database.js';
import { systemScope, type WorkspaceScope } from '../access/scopes.js';
import { AuditService } from '../audit/audit.service.js';
import { describeError, Logger } from '../logging/logger.js';
import { Continuity } from '../safety/continuity.js';
import { LedgerCopy } from '../safety/ledger-copy.js';
import { LedgerRepository } from '../safety/ledger.repository.js';
import { SafetyHealth } from '../safety/safety-health.js';
import {
  type DeletionRequest,
  DeletionsRepository,
  type DeletionTargets,
} from './deletions.repository.js';
import { Erasure } from './erasure.js';

/** What a deletion request is in the ledger. */
export const deletionKind = 'deletion';
export type DeletionFact = Pick<DeletionRequest, 'state' | 'reason' | 'targets'>;

const sweepEveryMs = 10_000;
/** Younger than this, the request that made it is probably still finishing it. */
const settleMs = 15_000;
const waitingTooLongMs = 5 * 60_000;
const perSweep = 50;
const dayMs = 86_400_000;
const compared = 50;

const unfinished = () =>
  new ApiException(
    503,
    'deletion_pending',
    'The deletion is recorded but isn’t finished yet, because its safety record couldn’t be saved. Nithly keeps trying and will finish it. Try again to check.',
  );

/** What a member asked to delete, worked out and allowed in the transaction that records it. */
export type Deletion = Pick<DeletionRequest, 'reason'> & {
  scope: WorkspaceScope;
  about: string;
  targets: Omit<DeletionTargets, 'receipts'>;
  audit: NonNullable<DeletionRequest['audit']>;
};

/**
 * Deletes for good, so that not even putting back a backup undoes it.
 *
 * 1. The request is written down here, in the transaction that checked who may make it.
 * 2. It is written to the safety ledger, which waits until it is durable.
 * 3. The data is deleted, and the request completed, in one transaction.
 *
 * Only then is anyone told that something is deleted. If a server stops in between, or the ledger
 * is away, the request waits, and any server finishes it. It deletes the records it names and no
 * others, so doing it again, or late, can't touch anything that came after it.
 */
@Injectable()
export class Deletions implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | undefined;
  private sweeping: Promise<void> | undefined;

  constructor(
    private readonly repository: DeletionsRepository,
    private readonly erasure: Erasure,
    private readonly db: Database,
    private readonly audit: AuditService,
    private readonly continuity: Continuity,
    private readonly ledger: LedgerRepository,
    private readonly copy: LedgerCopy,
    private readonly health: SafetyHealth,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    this.copy.register({ kind: deletionKind, changed: (from) => this.changed(from) });
    this.continuity.registerFactCheck((since) => this.remembered(since));
    this.health.register(async (now) => {
      const waiting = await this.repository.requests.findOne(
        { state: 'pending', requestedAt: { $lt: new Date(now.getTime() - waitingTooLongMs) } },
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

  /** Records what `prepare` allows, and does it. Throws unless it is done and can't be undone. */
  async request(prepare: (session: ClientSession) => Promise<Deletion>) {
    const record = () => this.db.transaction((session) => this.record(session, prepare));
    const request = await record().catch((error: unknown) => {
      // The same thing asked for twice at once: the other request is the one.
      if (duplicateKey(error)) {
        return record();
      }
      throw error;
    });
    try {
      await this.finish(request);
    } catch (error) {
      // Its last answer may have been lost, not its work.
      const now = await this.repository.requests
        .findOne({ _id: request._id }, { readConcern: 'majority' })
        .catch(() => null);
      if (now?.state !== 'completed') {
        this.logger.error(this.waiting(request, error));
        throw unfinished();
      }
    }
    return request.targets;
  }

  /**
   * The logs are the last place that knows of a deletion if the ledger is away and the database
   * is then lost as well. So they say which one, by the identifier of a contact or a response, and
   * never by a digest of an address, which could be guessed.
   */
  private waiting({ orgId, targets }: DeletionRequest, error: unknown) {
    const [contact] = targets.contacts;
    const [response] = targets.responses;
    return {
      event: 'deletion_waiting',
      workspaceId: orgId,
      resourceType: contact ? 'contact' : response ? 'response' : 'consent',
      resourceId: contact ?? response ?? targets.consents[0] ?? 'none',
      total: targets.responses.length,
      ...describeError(error),
    };
  }

  private async record(
    session: ClientSession,
    prepare: (session: ClientSession) => Promise<Deletion>,
  ) {
    const { scope, about, reason, targets, audit } = await prepare(session);
    const { orgId } = scope;
    const waiting = await this.repository.requests.findOne(
      { orgId, about, state: 'pending' },
      { session },
    );
    if (waiting) {
      return waiting;
    }
    const request: DeletionRequest = {
      _id: randomUUID(),
      orgId,
      state: 'pending',
      about,
      reason,
      targets: {
        ...targets,
        receipts: await this.erasure.receiptsOf(session, targets.responses),
      },
      audit,
      requestedAt: new Date(),
      attempts: 0,
    };
    await this.repository.requests.insertOne(request, { session });
    return request;
  }

  private fact({ _id, orgId, state, reason, targets, ...at }: DeletionRequest) {
    return {
      _id: `${deletionKind}:${_id}`,
      kind: deletionKind,
      orgId,
      at: at.completedAt ?? at.requestedAt,
      data: { state, reason, targets } satisfies DeletionFact,
    };
  }

  private async finish(request: DeletionRequest) {
    await this.copy.keep(this.fact(request));
    const { _id, orgId, reason, targets, audit } = request;
    const scope = systemScope(orgId, 'deletion');
    const done = await this.db.transaction(async (session) => {
      const now = new Date();
      // Written first: two servers finishing it at once run one after the other.
      const completed = await this.repository.requests.findOneAndUpdate(
        { _id, state: 'pending' },
        {
          $set: {
            state: 'completed',
            completedAt: now,
            purgeAt: new Date(now.getTime() + this.config.safety.retentionDays * dayMs),
          },
          $unset: { about: true },
          $inc: { attempts: 1 },
        },
        { session, returnDocument: 'after' },
      );
      if (!completed) {
        return null;
      }
      await this.erasure.eraseTargets(session, scope, targets, { now, reason, mayBeNewer: true });
      if (audit) {
        await this.audit.record(session, {
          ...audit,
          scope: 'workspace',
          orgId,
          details: { ...audit.details, request: _id },
        });
      }
      return completed;
    });
    if (done) {
      // The ledger already has what it needs. That it is done is copied later if this fails.
      await this.copy.keep(this.fact(done)).catch(() => undefined);
    }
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
    const waiting = await this.repository.requests
      .find(
        { state: 'pending', requestedAt: { $lt: new Date(now.getTime() - settleMs) } },
        { sort: { requestedAt: 1 }, limit: perSweep },
      )
      .toArray();
    for (const request of waiting) {
      try {
        await this.finish(request);
        this.logger.info({ event: 'deletion_finished', workspaceId: request.orgId });
      } catch (error) {
        this.logger.warn(this.waiting(request, error));
        // The ledger is away for all of them; anything else is one request's own trouble.
        await this.repository.requests.updateOne({ _id: request._id }, { $inc: { attempts: 1 } });
      }
    }
  }

  private async *changed(from: Date) {
    const requests = this.repository.requests.find(
      { $or: [{ state: 'pending' }, { state: 'completed', completedAt: { $gte: from } }] },
      { readConcern: 'majority' },
    );
    for await (const request of requests) {
      const { _id, orgId, at, data } = this.fact(request);
      yield { _id: _id.slice(deletionKind.length + 1), orgId, at, data };
    }
  }

  /** Whether the latest deletions in the ledger were done in this database. */
  private async remembered(since: Date) {
    const latest = await this.ledger.facts
      .find(
        { kind: deletionKind, at: { $gte: since } },
        { sort: { at: -1 }, limit: compared, projection: { 'data.state': 1 } },
      )
      .toArray();
    const requests = await this.repository.requests
      .find(
        { _id: { $in: latest.map(({ _id }) => _id.slice(deletionKind.length + 1)) } },
        { projection: { state: 1 }, readConcern: 'majority' },
      )
      .toArray();
    const states = new Map(requests.map(({ _id, state }) => [`${deletionKind}:${_id}`, state]));
    // One that waits in the ledger may be done here. The other way round, this database went back.
    return latest.every(({ _id, data }) => {
      const state = states.get(_id);
      return state && (state !== 'pending' || data['state'] === 'pending');
    });
  }
}
