import { Inject, Injectable } from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import type { AuditAction, AuditDetails } from '../audit/audit.repository.js';
import { Continuity } from './continuity.js';
import { auditKind, LedgerCopy } from './ledger-copy.js';
import { ledgerKeyId } from './ledger-keys.js';
import {
  coverOf,
  type LedgerDeployment,
  type LedgerFact,
  LedgerRepository,
} from './ledger.repository.js';
import {
  earlierReleases,
  type NotCovered,
  type PlatformState,
  type RecoveryLock,
  safetyLevel,
  SafetyRepository,
} from './safety.repository.js';

/** Refuses an operator's request without changing anything. Fixed sentences, safe to show. */
export class RecoveryRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecoveryRefused';
  }
}

export type RecoveryOperator = { by: string; reference: string };
/** One decision the backup may have forgotten. */
export type Decided = {
  action: AuditAction;
  resource: string;
  orgId: string | null;
  at: Date;
  details: AuditDetails;
};
export type RecoveryContext = {
  /**
   * The old database was closed first, so the ledger is known to have everything since the backup.
   * Otherwise nothing the backup says about access is trusted.
   */
  complete: boolean;
  /** The ledger has every deletion since the backup, record by record. */
  deletionsKnown: boolean;
  /** It has every marketing opt-out since the backup. */
  optOutsKnown: boolean;
  now: Date;
  /** When everything was stopped: what was put right after this belongs to this recovery. */
  begunAt: Date;
  reference: string;
  /** What was decided since the backup, oldest first. */
  decided: readonly Decided[];
  facts(kind: string): AsyncIterable<LedgerFact>;
  /** Everything of a kind the ledger holds, for facts that are safe to repeat at any time. */
  all(kind: string): AsyncIterable<LedgerFact>;
  /** From now on, marketing consent recorded until now isn't relied on. */
  holdConsents(): Promise<void>;
};
/** What a module did, counted, and what only a person can put right, by identifier. */
export type RecoveryResult = {
  done: Record<string, number>;
  review?: Record<string, readonly string[]>;
  /** Deletions that nothing here can repeat. Recovery can't finish until a person has. */
  unrepeated?: number;
};
/**
 * A module's part in putting a restored database right. It only ever takes away what the backup
 * brought back: access, keys, workflows that were off. It must be safe to run again.
 */
export type RecoveryParticipant = {
  name: string;
  reconcile(context: RecoveryContext): Promise<RecoveryResult>;
};

/** The last of several decisions about each thing. */
export const latestBy = (
  decided: readonly Decided[],
  actions: readonly AuditAction[],
): Map<string, Decided> =>
  new Map(
    decided
      .filter(({ action }) => actions.includes(action))
      .map((decision) => [decision.resource, decision]),
  );
export const resourcesOf = (decided: readonly Decided[], ...actions: AuditAction[]) => [
  ...new Set(
    decided.filter(({ action }) => actions.includes(action)).map(({ resource }) => resource),
  ),
];

/**
 * After everything was stopped, how long until nothing can change any more: servers notice within
 * a beat, and MongoDB ends any transaction within a minute.
 */
const settledMs = 2 * 60_000;
/** Decisions are read from a little before the backup: two clocks, and one long transaction. */
const slackMs = 2 * 60_000;
const historyKept = 100;
/** Without these nobody can say who was deleted since the backup, so it must not be used. */
const unusable: ReadonlySet<NotCovered> = new Set([
  'no_ledger',
  'backup_unknown',
  'backup_before_ledger',
  'backup_too_old',
]);
/** A ledger that hasn't heard of the database for this long can't show that this is the latest. */
const rebindWithinMs = 24 * 3_600_000;
/** Opt-outs are put back from the ledger, unless it doesn't have them all. */
const optOuts: ReadonlySet<AuditAction> = new Set<AuditAction>([
  'consent.withdrawn',
  'contact.marketing_changed',
]);
/** What only a person can do again: the backup holds what was changed back. */
const toReview = new Set<AuditAction>([
  ...optOuts,
  'submission.restricted',
  'contact.restricted',
  'website.archived',
  'website.domain_released',
  'website.domain_recovered',
  'privacy.retention_changed',
  'privacy.contact_retention_changed',
  'privacy.analytics_retention_changed',
]);

/** By workspace, then by what was decided: the identifiers it was about. */
const reviewList = ({ decided, optOutsKnown }: RecoveryContext) => {
  const list: Record<string, Partial<Record<AuditAction, string[]>>> = {};
  for (const { action, resource, orgId } of decided) {
    if (toReview.has(action) && !(optOutsKnown && optOuts.has(action))) {
      const workspace = (list[orgId ?? 'none'] ??= {});
      const about = (workspace[action] ??= []);
      if (!about.includes(resource)) {
        about.push(resource);
      }
    }
  }
  return list;
};

/** Recovery after a backup was restored: an operator's steps, each recorded. */
@Injectable()
export class Recovery {
  private readonly participants: RecoveryParticipant[] = [];

  constructor(
    private readonly repository: SafetyRepository,
    private readonly ledger: LedgerRepository,
    private readonly continuity: Continuity,
    private readonly copy: LedgerCopy,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  register(participant: RecoveryParticipant) {
    this.participants.push(participant);
  }

  private async read() {
    const ledger = await this.continuity.ledgerAnswer();
    if (ledger === undefined) {
      throw new RecoveryRefused('The ledger doesn’t answer. Check LEDGER_MONGODB_URI, then retry.');
    }
    const state = await this.repository.state.findOne({ _id: 'platform' });
    return { state, ledger };
  }

  /**
   * Whether the ledger covers everything between the backup and the moment the old database was
   * last written, and if not, why. How recently it was copied proves nothing: a key revoked in the
   * last seconds, while the ledger was away, leaves no trace. Only closing the database does.
   */
  private coverage(
    state: PlatformState | null,
    ledger: LedgerDeployment | null,
    given: Date | undefined,
    now: Date,
  ) {
    const backupAt = state?.beatAt ?? null;
    // An operator may know that it was used later than anything here says.
    const used = given ?? ledger?.closedAt ?? now;
    const missing: NotCovered | null = !ledger
      ? 'no_ledger'
      : !state || !backupAt || ledger.databaseId !== state.databaseId
        ? 'backup_unknown'
        : backupAt < coverOf(ledger)
          ? 'backup_before_ledger'
          : now.getTime() - backupAt.getTime() >= this.config.safety.retentionDays * 86_400_000
            ? 'backup_too_old'
            : !ledger.closedAt || ledger.copiedThrough < ledger.closedAt || used > ledger.closedAt
              ? 'not_closed'
              : null;
    const since = (from: Date | undefined) =>
      Boolean(backupAt && from && backupAt >= from) && !(missing && unusable.has(missing));
    return {
      backupAt,
      complete: missing === null,
      missing,
      deletionsKnown: since(ledger?.deletionsFrom),
      optOutsKnown:
        missing === null && since(ledger?.optOutsFrom) && this.hasSecrets(ledger, backupAt),
    };
  }

  /** Whether the secrets the opt-outs were written under since the backup are all configured. */
  private hasSecrets(ledger: LedgerDeployment | null, backupAt: Date | null) {
    const { optOuts, secrets } = this.config.safety;
    const known = new Set(secrets.map(ledgerKeyId));
    return (
      optOuts &&
      Object.entries(ledger?.optOutKeys ?? {}).every(
        ([key, usedAt]) => known.has(key) || (backupAt !== null && usedAt < backupAt),
      )
    );
  }

  async status(incidentAt?: Date, now = new Date()) {
    const { state, ledger } = await this.read();
    return {
      recovery: state?.stopped ?? ledger?.recovery ?? null,
      reconciled: state?.reconciled ?? null,
      sameDatabase: this.continuity.doubt(state, ledger) === null,
      ledger: ledger && {
        coveredFrom: coverOf(ledger),
        copiedThrough: ledger.copiedThrough,
        lastSeen: ledger.beatAt,
        closedAt: ledger.closedAt ?? null,
        /** As the servers last wrote it, not as this tool is configured. */
        keepsForDays: ledger.retentionDays ?? null,
      },
      configured: {
        backupMaxAgeDays: this.config.safety.backupMaxAgeDays ?? null,
        ledgerRetentionDays: this.config.safety.retentionDays,
        optOuts: this.config.safety.optOuts,
      },
      ...this.coverage(state, ledger, incidentAt, now),
    };
  }

  /**
   * A newer release has written down something that this one can't repeat. Nothing is changed, not
   * even by reconciling: what it takes away for want of knowing better wouldn't come back.
   */
  private refuseIfOlder(ledger: LedgerDeployment | null) {
    if ((ledger?.recoveryLevel ?? 0) > safetyLevel) {
      throw new RecoveryRefused(
        'A newer release has recorded deletions that this one can’t repeat. Deploy the newest release that used this database, then run this again from there. Nothing was changed.',
      );
    }
  }

  private note(action: string, { by, reference }: RecoveryOperator, at: Date, value?: string) {
    const entry = { action, at, by, reference, ...(value && { value }) };
    return { $push: { history: { $each: [entry], $slice: -historyKept } } };
  }

  /** Stops everything before a restore, or because of one nothing noticed. */
  async begin(operator: RecoveryOperator, now = new Date()) {
    await this.read();
    await this.continuity.begin({ why: 'announced', at: now, ...operator });
    await this.repository.state.updateOne({ _id: 'platform' }, this.note('begin', operator, now));
  }

  /**
   * Copies the last of a database that has been stopped, and writes down that it is all there. A
   * restore after this gives everyone exactly the access they had; one without it, only owners.
   */
  async close(operator: RecoveryOperator, now = new Date()) {
    const { state, ledger } = await this.read();
    const lock = state?.stopped;
    if (!ledger || !state || ledger.databaseId !== state.databaseId) {
      throw new RecoveryRefused('This ledger doesn’t belong to this database.');
    }
    if (lock?.why !== 'announced' || ledger.recovery?.why !== 'announced') {
      throw new RecoveryRefused(
        'Only a database that was stopped with begin, before any restore, can be closed.',
      );
    }
    if (this.continuity.doubt(state, ledger)) {
      throw new RecoveryRefused('This isn’t the database as it last was, so it can’t be closed.');
    }
    if (now.getTime() - lock.at.getTime() < settledMs) {
      throw new RecoveryRefused(
        'Something may still be under way. Close it two minutes after begin.',
      );
    }
    await this.copy.copy(now);
    await this.ledger.deployments.updateOne(
      { _id: 'deployment', databaseId: state.databaseId },
      { $set: { closedAt: now } },
    );
    await this.repository.state.updateOne({ _id: 'platform' }, this.note('close', operator, now));
  }

  private async *facts(kind: string, from: Date | null): AsyncIterable<LedgerFact> {
    if (this.ledger.configured) {
      yield* this.ledger.facts.find(
        { kind, ...(from && { at: { $gte: from } }) },
        { sort: { at: 1 } },
      );
    }
  }

  /** What was decided since the backup, or all the ledger knows when its time isn't known. */
  private async context(
    covered: ReturnType<Recovery['coverage']>,
    now: Date,
    reference: string,
    begunAt = now,
  ): Promise<RecoveryContext> {
    const { backupAt, complete, deletionsKnown, optOutsKnown } = covered;
    const from = backupAt && new Date(backupAt.getTime() - slackMs);
    const facts: LedgerFact[] = [];
    for await (const fact of this.facts(auditKind, from)) {
      facts.push(fact);
    }
    // One written ahead counts only while the change itself hasn't been copied.
    const copied = new Set(facts.map(({ _id }) => _id));
    const decided = facts
      .filter(({ ahead, data }) => !ahead || !copied.has(`${auditKind}:${String(data['event'])}`))
      .map(({ orgId, at, data }): Decided => {
        const { action, resource, details } = data as Pick<
          Decided,
          'action' | 'resource' | 'details'
        >;
        return { action, resource, details, at, orgId: orgId ?? null };
      });
    return {
      complete,
      deletionsKnown,
      optOutsKnown,
      now,
      begunAt,
      reference,
      decided,
      // Facts change as time goes on: one about someone may be older than the backup, and lifted.
      facts: (kind) => this.facts(kind, from),
      all: (kind) => this.facts(kind, null),
      holdConsents: async () => {
        await this.repository.state.updateOne({ _id: 'platform' }, { $max: { consentsFrom: now } });
      },
    };
  }

  /** What reconciling would go by, without changing anything. */
  async plan(incidentAt?: Date, now = new Date()) {
    const { state, ledger } = await this.read();
    const covered = this.coverage(state, ledger, incidentAt, now);
    const { decided } = await this.context(covered, now, 'plan');
    const counts: Record<string, number> = {};
    for (const { action } of decided) {
      counts[action] = (counts[action] ?? 0) + 1;
    }
    return { ...covered, forgotten: counts };
  }

  /**
   * Puts right what the backup brought back. With a complete ledger, what was decided since is
   * decided again. Without one, nothing the backup says about access is believed: support checks
   * who each owner is before they can sign in, and they give everyone else their access again.
   */
  async reconcile(operator: RecoveryOperator, incidentAt?: Date, now = new Date()) {
    const { state, ledger } = await this.read();
    this.refuseIfOlder(ledger);
    const lock = state?.stopped ?? ledger?.recovery;
    if (!lock) {
      throw new RecoveryRefused('Recovery hasn’t begun. Begin it first, so that nothing runs.');
    }
    const covered = this.coverage(state, ledger, incidentAt, now);
    const context = await this.context(covered, now, operator.reference, lock.at);
    const results: Record<string, RecoveryResult> = {};
    for (const { name, reconcile } of this.participants) {
      results[name] = await reconcile(context);
    }
    const { complete, backupAt, missing } = covered;
    const unrepeated = Object.values(results).reduce(
      (total, result) => total + (result.unrepeated ?? 0),
      0,
    );
    await this.repository.state.updateOne(
      { _id: 'platform' },
      {
        $set: {
          reconciled: {
            at: new Date(),
            level: safetyLevel,
            complete,
            backupAt,
            ...(missing && { missing }),
            ...(unrepeated > 0 && { unrepeated }),
          },
        },
        ...this.note('reconcile', operator, now, complete ? 'complete' : 'conservative'),
      },
    );
    return { ...covered, results, toDoAgain: reviewList(context) };
  }

  /**
   * Starts everything again. Customer email stays paused until it is resumed on its own.
   * `handled`: a person has seen to the deletions that nothing here could repeat, which includes
   * any that were asked for while neither the ledger nor, soon after, the database could keep them.
   */
  async finish(
    operator: RecoveryOperator,
    { handled = false }: { handled?: boolean } = {},
    now = new Date(),
  ) {
    const { state, ledger } = await this.read();
    const lock = state?.stopped ?? ledger?.recovery;
    if (!state || !lock) {
      throw new RecoveryRefused('Recovery hasn’t begun, so there is nothing to finish.');
    }
    this.refuseIfOlder(ledger);
    const { reconciled } = state;
    if (reconciled && (reconciled.level ?? 2) < (ledger?.recoveryLevel ?? 0)) {
      throw new RecoveryRefused(
        'This was reconciled by an earlier release, which can’t repeat everything that was deleted. Reconcile again. If it took access away that it shouldn’t have, put the backup back first.',
      );
    }
    if (!reconciled || reconciled.at < lock.at) {
      throw new RecoveryRefused('Reconcile first. Nothing that was restored has been put right.');
    }
    if (ledger && ledger.databaseId !== state.databaseId) {
      throw new RecoveryRefused(
        'This ledger belongs to another database. Set LEDGER_MONGODB_DATABASE to a new, empty one, then retry.',
      );
    }
    if (this.ledger.configured && reconciled.missing && unusable.has(reconciled.missing)) {
      throw new RecoveryRefused(
        'Nobody can say who was deleted since this backup, so it can’t be used. Put back a newer one, from within the ledger’s cover, then reconcile again.',
      );
    }
    if (this.ledger.configured && !reconciled.complete && !handled) {
      throw new RecoveryRefused(
        'The old database wasn’t closed, so a deletion asked for in its last moments may be missing. Look for deletion_waiting in the servers’ logs, repeat each by hand or tell whoever asked, then add --deletions-handled.',
      );
    }
    if (reconciled.unrepeated && !handled) {
      throw new RecoveryRefused(
        `${reconciled.unrepeated} deletions couldn’t be repeated, because the ledger only has their number. Repeat them by hand, then add --deletions-handled.`,
      );
    }
    await this.release(state, ledger, operator, now, {
      action: handled ? 'finish-deletions-handled' : 'finish',
      // What came before is known to nobody, so the next recovery can't rely on it.
      coveredFrom: ledger && reconciled.complete ? coverOf(ledger) : now,
    });
  }

  /** Nothing was restored after all: provable, because the database hasn't gone back. */
  async notRestored(operator: RecoveryOperator, now = new Date()) {
    const { state, ledger } = await this.read();
    const lock: RecoveryLock | undefined = state?.stopped ?? ledger?.recovery;
    if (!state || !lock) {
      throw new RecoveryRefused('Recovery hasn’t begun, so there is nothing to undo.');
    }
    if (this.continuity.doubt(state, ledger) || (!ledger && lock.why !== 'announced')) {
      throw new RecoveryRefused(
        'This isn’t the database as it last was. Reconcile it, then finish.',
      );
    }
    await this.release(state, ledger, operator, now, {
      action: 'not-restored',
      coveredFrom: ledger ? coverOf(ledger) : now,
    });
  }

  private async release(
    state: PlatformState,
    ledger: LedgerDeployment | null,
    operator: RecoveryOperator,
    now: Date,
    { action, coveredFrom }: { action: string; coveredFrom: Date },
  ) {
    // Past both, so the difference that gave the restore away is gone.
    const beat = Math.max(state.beat, ledger?.beat ?? 0) + 1_000;
    await this.repository.state.updateOne(
      { _id: 'platform' },
      {
        $set: { beat, beatAt: now, aliveAt: now, recovery: earlierReleases },
        $unset: { stopped: true },
        ...this.note(action, operator, now),
      },
    );
    if (ledger) {
      await this.ledger.deployments.updateOne(
        { _id: 'deployment' },
        {
          $set: {
            beat,
            beatAt: now,
            ...this.ledger.coverBegins(ledger, coveredFrom),
            comparedFrom: now,
          },
          $unset: { recovery: true, closedAt: true },
        },
      );
    } else if (this.ledger.configured) {
      await this.continuity.bind({ databaseId: state.databaseId, beat }, now);
    }
  }

  /** For a module's own step in a recovery, so that every step is found in one place. */
  async record(action: string, operator: RecoveryOperator, value: string, now = new Date()) {
    await this.repository.state.updateOne(
      { _id: 'platform' },
      this.note(action, operator, now, value),
    );
  }

  /** Gives this database a new, empty ledger, after the old one was lost. */
  async rebind(operator: RecoveryOperator, now = new Date()) {
    const { state, ledger } = await this.read();
    if (!this.ledger.configured) {
      throw new RecoveryRefused('No ledger is configured.');
    }
    if (ledger || !state) {
      throw new RecoveryRefused('Only an empty ledger can be given to this database.');
    }
    const last = Math.max(state.beatAt?.getTime() ?? 0, state.aliveAt?.getTime() ?? 0);
    if (now.getTime() - last > rebindWithinMs) {
      throw new RecoveryRefused(
        'This database hasn’t been in use for over a day, so it may be a backup. Connect the ledger it had. If that is lost, nobody can say who was deleted since.',
      );
    }
    await this.continuity.bind(state, now);
    await this.repository.state.updateOne({ _id: 'platform' }, this.note('rebind', operator, now));
  }
}
