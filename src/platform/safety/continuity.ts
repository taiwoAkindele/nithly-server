import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { type Config, CONFIG } from '../../config/config.js';
import { duplicateKey } from '../../database/database.js';
import { describeError, Logger } from '../logging/logger.js';
import { type LedgerDeployment, LedgerRepository } from './ledger.repository.js';
import { type PlatformState, type RecoveryLock, SafetyRepository } from './safety.repository.js';

export const beatEveryMs = 10_000;
/**
 * What this version knows about sending safely. Raise it with a change that an earlier version
 * would undo, and set `minimumLevel` in the migration that comes with it: the earlier version
 * then keeps running, without customer email.
 */
export const safetyLevel = 1;

/** Read: a ledger's deployment; null when it has none; undefined when it doesn't answer. */
type LedgerAnswer = LedgerDeployment | null | undefined;

/**
 * Notices that an earlier backup replaced the database, and stops everything until an operator
 * has put right what it forgot: removed people are members again, revoked keys work, and people
 * who asked to stop would be emailed.
 *
 * While servers run they raise a number here and copy it to the ledger, always in that order. So
 * the number here is never below the ledger's, unless this database went back. Time plays no
 * part: a server that slept, restarted or was away for a month finds both as it left them.
 */
@Injectable()
export class Continuity implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | undefined;
  private checking: Promise<void> | undefined;
  private checked = false;
  private lock: RecoveryLock | undefined;
  /** What this process has seen here itself, and what it had seen a while before. */
  private seen: { databaseId: string; beat: number } | undefined;
  private floor = 0;
  private databaseId: string | null = null;
  /** The ledger has confirmed, since this process started, that this is the same database. */
  private confirmed = false;
  private readonly listeners: (() => Promise<void>)[] = [];

  constructor(
    private readonly repository: SafetyRepository,
    private readonly ledger: LedgerRepository,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** The first look is taken before the server listens. A ledger that is away doesn't stop it. */
  async onApplicationBootstrap() {
    if (!this.config.safety.watch) {
      return;
    }
    await this.attempt();
    this.timer = setInterval(() => void this.attempt(), beatEveryMs);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** Called after each look that found nothing wrong and a ledger that answers. */
  onConfirmed(listener: () => Promise<void>) {
    this.listeners.push(listener);
  }

  private async attempt() {
    try {
      await this.look();
    } catch (error) {
      this.logger.error({ event: 'continuity_failed', ...describeError(error) });
    }
  }

  /** Looks at which database this is. Two callers at once share one look. */
  look() {
    this.checking ??= this.check().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  /** Why nothing may run now, or null. From memory: it is at most one beat old. */
  async locked(): Promise<RecoveryLock | null> {
    if (!this.checked && this.config.safety.watch) {
      await this.look();
    }
    return this.lock ?? null;
  }

  /** This deployment's own identifier, which marks its emails. Null until it is known. */
  get deployment() {
    return this.databaseId;
  }

  /** Whether the ledger, where there is one, has said that this is the same database. */
  get trusted() {
    return !this.lock && this.seen !== undefined && (this.confirmed || !this.ledger.configured);
  }

  /**
   * Whether customer email may go, by the state its own transaction reads: a server still
   * running while its database is replaced can't let even one through.
   */
  async allowsEmail(session: ClientSession) {
    const state = await this.repository.state.findOne({ _id: 'platform' }, { session });
    return (
      this.trusted &&
      state !== null &&
      !state.recovery &&
      state.databaseId === this.seen?.databaseId &&
      state.beat >= this.floor &&
      (state.minimumLevel ?? 0) <= safetyLevel
    );
  }

  /** For monitoring and tools. `unreachable`: the ledger doesn't answer. */
  async ledgerAnswer(): Promise<LedgerAnswer> {
    if (!this.ledger.configured) {
      return null;
    }
    try {
      return await this.ledger.deployments.findOne({ _id: 'deployment' });
    } catch (error) {
      this.logger.warn({ event: 'ledger_unreachable', ...describeError(error) });
      return undefined;
    }
  }

  /** Whether this is the database the ledger, or this process, knew. */
  doubt(state: PlatformState | null, ledger: LedgerAnswer) {
    if (ledger && ledger.databaseId !== state?.databaseId) {
      return 'other_database' as const;
    }
    const wentBack =
      (ledger && state && state.beat < ledger.beat) ||
      (this.seen && (state?.databaseId !== this.seen.databaseId || state.beat < this.seen.beat));
    return wentBack ? ('earlier_data' as const) : null;
  }

  private async check(now = new Date()) {
    // The ledger first: this database has always got further by the time it is read.
    const ledger = await this.ledgerAnswer();
    const state = await this.repository.state.findOne({ _id: 'platform' });
    this.databaseId = state?.databaseId ?? null;
    const known = state?.recovery ?? ledger?.recovery;
    if (known) {
      this.stop(known);
      return;
    }
    const why = this.doubt(state, ledger);
    if (why) {
      await this.begin({ why, at: now, by: 'continuity' });
      return;
    }
    if (
      this.ledger.configured &&
      !this.confirmed &&
      (ledger === undefined || this.emptied(state, ledger))
    ) {
      // Nobody can say yet whether this database went back. Raising its number now could take it
      // past the ledger's, and hide that it did.
      this.lock = undefined;
      this.checked = true;
      return;
    }
    const next = await this.beat(state, now);
    if (!next) {
      // Something changed it meanwhile. The next look finds out what.
      return;
    }
    this.floor = this.seen?.beat ?? next.beat - 1;
    this.databaseId = next.databaseId;
    this.seen = { databaseId: next.databaseId, beat: next.beat };
    this.lock = undefined;
    this.checked = true;
    if (this.ledger.configured && ledger !== undefined) {
      await this.confirm(next, ledger, now);
    }
  }

  /** The ledger knew this database once and has forgotten it: only an operator binds it again. */
  private emptied(state: PlatformState | null, ledger: LedgerDeployment | null) {
    if (ledger || !state?.boundAt) {
      return false;
    }
    this.confirmed = false;
    this.logger.warn({ event: 'safety_alert', outcome: 'ledger_empty' });
    return true;
  }

  private async beat(state: PlatformState | null, now: Date) {
    if (!state) {
      try {
        await this.repository.state.insertOne({
          _id: 'platform',
          databaseId: randomUUID(),
          beat: 0,
        });
      } catch (error) {
        if (!duplicateKey(error)) {
          throw error;
        }
      }
    }
    return this.repository.state.findOneAndUpdate(
      {
        _id: 'platform',
        recovery: { $exists: false },
        ...(state && { databaseId: state.databaseId, beat: { $gte: state.beat } }),
      },
      { $inc: { beat: 1 }, $set: { beatAt: now } },
      { returnDocument: 'after', writeConcern: { w: 'majority' } },
    );
  }

  /** Tells the ledger how far this database is. Without its answer, everything else goes on. */
  private async confirm(state: PlatformState, ledger: LedgerDeployment | null, now: Date) {
    try {
      if (this.emptied(state, ledger)) {
        return;
      }
      if (!ledger) {
        await this.bind(state, now);
      }
      await this.ledger.deployments.updateOne(
        { _id: 'deployment', databaseId: state.databaseId },
        { $max: { beat: state.beat, beatAt: now } },
      );
      this.confirmed = true;
      for (const listener of this.listeners) {
        await listener();
      }
    } catch (error) {
      this.logger.warn({ event: 'ledger_unreachable', ...describeError(error) });
    }
  }

  /** Gives an empty ledger to this database. It knows nothing of what came before. */
  async bind({ databaseId, beat }: Pick<PlatformState, 'databaseId' | 'beat'>, now: Date) {
    await this.ledger.prepare();
    try {
      await this.ledger.deployments.insertOne({
        _id: 'deployment',
        databaseId,
        beat,
        beatAt: now,
        coveredFrom: now,
        copiedThrough: now,
      });
    } catch (error) {
      if (!duplicateKey(error)) {
        throw error;
      }
    }
    await this.repository.state.updateOne({ _id: 'platform' }, { $set: { boundAt: now } });
  }

  private stop(lock: RecoveryLock) {
    if (!this.lock) {
      this.logger.error({ event: 'safety_alert', outcome: 'recovery_mode', reason: lock.why });
    }
    this.lock = lock;
    this.checked = true;
    // Whatever comes next is another state of affairs: it is looked at afresh.
    this.seen = undefined;
    this.confirmed = false;
  }

  /** Stops everything, in this database and in the ledger, so neither a restart nor a restore starts it. */
  async begin(lock: RecoveryLock) {
    this.stop(lock);
    // A ledger that belongs to another database isn't ours to stop.
    if (lock.why !== 'other_database' && this.ledger.configured) {
      await this.ledger.deployments
        .updateOne(
          { _id: 'deployment', recovery: { $exists: false } },
          { $set: { recovery: lock } },
        )
        .catch((error: unknown) =>
          this.logger.warn({ event: 'ledger_unreachable', ...describeError(error) }),
        );
    }
    await this.repository.state.updateOne(
      { _id: 'platform', recovery: { $exists: false } },
      { $set: { recovery: lock } },
    );
    if (!(await this.repository.state.findOne({ _id: 'platform' }))) {
      await this.repository.state.insertOne({
        _id: 'platform',
        databaseId: randomUUID(),
        beat: 0,
        recovery: lock,
      });
    }
  }
}
