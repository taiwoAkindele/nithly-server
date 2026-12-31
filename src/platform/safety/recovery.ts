import { Inject, Injectable } from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import type { AuditAction, AuditDetails } from '../audit/audit.repository.js';
import { Continuity } from './continuity.js';
import { auditKind } from './ledger-copy.js';
import { type LedgerDeployment, type LedgerFact, LedgerRepository } from './ledger.repository.js';
import { type PlatformState, SafetyRepository } from './safety.repository.js';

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
  /** The ledger knows everything since the backup. Otherwise nothing it doesn't say is trusted. */
  complete: boolean;
  now: Date;
  reference: string;
  /** What was decided since the backup, oldest first. */
  decided: readonly Decided[];
  facts(kind: string): AsyncIterable<LedgerFact>;
};
/** What a module did, counted, and what only a person can put right, by identifier. */
export type RecoveryResult = {
  done: Record<string, number>;
  review?: Record<string, readonly string[]>;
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

/** The ledger is written right after each beat: a gap longer than this means it was away. */
const gapMs = 30_000;
/** Decisions are read from a little before the backup: two clocks, and one long transaction. */
const slackMs = 2 * 60_000;
const historyKept = 100;
/** What only a person can do again: the backup holds what was deleted or changed back. */
const toReview = new Set<AuditAction>([
  'submission.deleted',
  'submission.restricted',
  'personal_data.deleted',
  'consent.withdrawn',
  'contact.marketing_changed',
  'contact.restricted',
  'contact.deleted',
  'contact.erased',
  'website.archived',
  'website.domain_released',
  'website.domain_recovered',
  'privacy.retention_changed',
  'privacy.contact_retention_changed',
  'privacy.analytics_retention_changed',
]);

/** By workspace, then by what was decided: the identifiers it was about. */
const reviewList = (decided: readonly Decided[]) => {
  const list: Record<string, Partial<Record<AuditAction, string[]>>> = {};
  for (const { action, resource, orgId } of decided) {
    if (toReview.has(action)) {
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
   * last written, and if not, why.
   */
  private coverage(
    state: PlatformState | null,
    ledger: LedgerDeployment | null,
    incidentAt: Date | undefined,
    now: Date,
  ) {
    const backupAt = state?.beatAt ?? null;
    const missing = !ledger
      ? 'no_ledger'
      : !state || !backupAt || ledger.databaseId !== state.databaseId
        ? 'backup_unknown'
        : backupAt < ledger.coveredFrom
          ? 'backup_before_ledger'
          : now.getTime() - backupAt.getTime() >= this.config.safety.retentionDays * 86_400_000
            ? 'backup_too_old'
            : ledger.copiedThrough.getTime() <
                Math.max(ledger.beatAt.getTime(), incidentAt?.getTime() ?? 0) - gapMs
              ? 'ledger_behind'
              : null;
    return { backupAt, complete: missing === null, missing };
  }

  async status(incidentAt?: Date, now = new Date()) {
    const { state, ledger } = await this.read();
    return {
      recovery: state?.recovery ?? ledger?.recovery ?? null,
      reconciled: state?.reconciled ?? null,
      sameDatabase: this.continuity.doubt(state, ledger) === null,
      ledger: ledger && {
        coveredFrom: ledger.coveredFrom,
        copiedThrough: ledger.copiedThrough,
        lastSeen: ledger.beatAt,
      },
      ...this.coverage(state, ledger, incidentAt, now),
    };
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
    { backupAt, complete }: { backupAt: Date | null; complete: boolean },
    now: Date,
    reference: string,
  ): Promise<RecoveryContext> {
    const from = backupAt && new Date(backupAt.getTime() - slackMs);
    const decided: Decided[] = [];
    for await (const { orgId, at, data } of this.facts(auditKind, from)) {
      const { action, resource, details } = data as Pick<
        Decided,
        'action' | 'resource' | 'details'
      >;
      decided.push({ action, resource, details, at, orgId: orgId ?? null });
    }
    // Facts change as time goes on: one about someone may be older than the backup, and lifted.
    return { complete, now, reference, decided, facts: (kind) => this.facts(kind, from) };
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
   * decided again. Without one, nothing the backup says about access is believed: owners prove
   * who they are by email, and give everyone else their access again.
   */
  async reconcile(operator: RecoveryOperator, incidentAt?: Date, now = new Date()) {
    const { state, ledger } = await this.read();
    if (!state?.recovery && !ledger?.recovery) {
      throw new RecoveryRefused('Recovery hasn’t begun. Begin it first, so that nothing runs.');
    }
    const covered = this.coverage(state, ledger, incidentAt, now);
    const context = await this.context(covered, now, operator.reference);
    const results: Record<string, RecoveryResult> = {};
    for (const { name, reconcile } of this.participants) {
      results[name] = await reconcile(context);
    }
    const { complete, backupAt } = covered;
    await this.repository.state.updateOne(
      { _id: 'platform' },
      {
        $set: { reconciled: { at: new Date(), complete, backupAt } },
        ...this.note('reconcile', operator, now, complete ? 'complete' : 'conservative'),
      },
    );
    return { ...covered, results, toDoAgain: reviewList(context.decided) };
  }

  /** Starts everything again. Customer email stays paused until it is resumed on its own. */
  async finish(operator: RecoveryOperator, now = new Date()) {
    const { state, ledger } = await this.read();
    const lock = state?.recovery ?? ledger?.recovery;
    if (!state || !lock) {
      throw new RecoveryRefused('Recovery hasn’t begun, so there is nothing to finish.');
    }
    const { reconciled } = state;
    if (!reconciled || reconciled.at < lock.at) {
      throw new RecoveryRefused('Reconcile first. Nothing that was restored has been put right.');
    }
    if (ledger && ledger.databaseId !== state.databaseId) {
      throw new RecoveryRefused(
        'This ledger belongs to another database. Set LEDGER_MONGODB_DATABASE to a new, empty one, then retry.',
      );
    }
    await this.release(state, ledger, operator, now, {
      action: 'finish',
      // What came before is known to nobody, so the next recovery can't rely on it.
      coveredFrom: ledger && reconciled.complete ? ledger.coveredFrom : now,
    });
  }

  /** Nothing was restored after all: provable, because the database hasn't gone back. */
  async notRestored(operator: RecoveryOperator, now = new Date()) {
    const { state, ledger } = await this.read();
    const lock = state?.recovery ?? ledger?.recovery;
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
      coveredFrom: ledger?.coveredFrom ?? now,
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
        $set: { beat, beatAt: now },
        $unset: { recovery: true },
        ...this.note(action, operator, now),
      },
    );
    if (ledger) {
      await this.ledger.deployments.updateOne(
        { _id: 'deployment' },
        { $set: { beat, beatAt: now, coveredFrom }, $unset: { recovery: true } },
      );
    } else if (this.ledger.configured) {
      await this.continuity.bind({ databaseId: state.databaseId, beat }, now);
    }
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
    await this.continuity.bind(state, now);
    await this.repository.state.updateOne({ _id: 'platform' }, this.note('rebind', operator, now));
  }
}
