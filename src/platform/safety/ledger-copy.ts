import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import type { AuditAction, AuditDetails } from '../audit/audit.repository.js';
import { type AuditEvent, AuditRepository } from '../audit/audit.repository.js';
import { AuditService } from '../audit/audit.service.js';
import { describeError, Logger } from '../logging/logger.js';
import { Continuity } from './continuity.js';
import { ledgerKeyId } from './ledger-keys.js';
import { type LedgerDeployment, type LedgerFact, LedgerRepository } from './ledger.repository.js';

/** What a module adds to the ledger: what changed since a time, whichever server changed it. */
export type LedgerSource = {
  kind: string;
  changed(from: Date): AsyncIterable<Omit<LedgerFact, 'kind' | 'purgeAt' | 'ahead'>>;
};
/** Something about to be stored, that a restore must not undo. */
export type AheadFact = Pick<LedgerFact, 'kind' | 'at' | 'data'> & { orgId?: string };

/** The ledger doesn't answer, or doesn't belong to this database, so it can't be relied on now. */
export class LedgerUnavailable extends Error {
  constructor(options?: ErrorOptions) {
    super('The safety ledger is unavailable.', options);
    this.name = 'LedgerUnavailable';
  }
}

/** A transaction commits after the time it writes down. MongoDB ends any within a minute. */
const overlapMs = 2 * 60_000;
const batch = 500;
const dayMs = 86_400_000;
/** After it didn't answer, changes that needn't wait for it don't, for this long. */
const restMs = 10_000;
/** What a ledger from before periods were written down kept its facts for. */
const formerRetentionDays = 90;
/** How many of the latest facts are compared with the database before it is trusted. */
const compared = 50;

/**
 * Decisions a backup would undo, with what a recovery needs to know of each. Everything else
 * that is audited stays in the main database: no names, no hostnames, no one's identity.
 */
export const auditKind = 'audit';
/** Marketing opt-outs: who asked a business to stop writing, as a keyed digest. */
export const optOutKind = 'opt_out';
const kept: Partial<Record<AuditAction, readonly string[]>> = {
  'account.password_changed': [],
  'member.joined': [],
  'member.removed': [],
  'member.access_changed': ['role', 'contacts', 'campaigns', 'automation'],
  'api_key.revoked': [],
  'website.archived': [],
  'website.restored': [],
  'website.domain_released': [],
  'website.domain_recovered': [],
  'form.closed': [],
  'form.reopened': [],
  'form.archived': [],
  'form.restored': [],
  'submission.restricted': [],
  'submission.deleted': ['request'],
  'consent.withdrawn': [],
  'personal_data.deleted': ['request'],
  'contact.marketing_changed': [],
  'contact.restricted': [],
  'contact.deleted': ['kept'],
  'contact.erased': ['request'],
  'privacy.retention_changed': [],
  'privacy.contact_retention_changed': [],
  'privacy.analytics_retention_changed': [],
  'workflow.updated': [],
  'workflow.published': [],
  'workflow.activated': [],
  'workflow.paused': [],
  'workflow.archived': [],
  'workflow.restored': [],
  'workflow.deleted': [],
  'email.reply_address_removed': [],
  'email.sending_held': ['reason'],
  'email.sending_released': [],
  'email.sending_changed': ['change', 'daily'],
  'workspace.collection_flagged': ['to', 'reason'],
  'workspace.collection_review_approved': ['to', 'reason'],
  'workspace.collection_review_rejected': ['to', 'reason'],
  'workspace.collection_suspended': ['to', 'reason'],
  'workspace.collection_restored': ['to', 'reason'],
};
const actions = Object.keys(kept) as AuditAction[];
/** Those that take something away. They are written ahead, so not even the last one is lost. */
const protective: ReadonlySet<AuditAction> = new Set<AuditAction>([
  'account.password_changed',
  'member.removed',
  'member.access_changed',
  'api_key.revoked',
  'website.archived',
  'website.domain_released',
  'form.closed',
  'form.archived',
  'submission.restricted',
  'contact.restricted',
  'workflow.paused',
  'workflow.archived',
  'workflow.deleted',
  'email.reply_address_removed',
  'email.sending_held',
  'workspace.collection_flagged',
  'workspace.collection_suspended',
]);
const pick = (details: AuditDetails | undefined, names: readonly string[]) =>
  Object.fromEntries(
    names.flatMap((name) => (details?.[name] === undefined ? [] : [[name, details[name]]])),
  );

/** An audit event as the ledger keeps it. */
const decisionOf = ({ action, resource, details }: AuditEvent) => ({
  action,
  resource: resource.id,
  details: pick(details, kept[action] ?? []),
});

/**
 * Keeps the ledger up to date by reading what changed, rather than by being told: a change made
 * while it was away is copied all the same. What takes something away is written ahead of its
 * change as well, so a server that stops at that moment can't lose it.
 */
@Injectable()
export class LedgerCopy implements OnModuleInit {
  private readonly sources: LedgerSource[] = [];
  /** What this process has written lately, so the overlap isn't written again each time. */
  private readonly written = new Map<string, number>();
  private restUntil = 0;

  constructor(
    private readonly ledger: LedgerRepository,
    private readonly audit: AuditRepository,
    private readonly auditing: AuditService,
    private readonly continuity: Continuity,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    this.register({ kind: auditKind, changed: (from) => this.decisions(from) });
    if (this.config.safety.watch) {
      this.auditing.onRecorded(async (event) => {
        if (protective.has(event.action)) {
          const orgId = event.scope === 'workspace' ? { orgId: event.orgId } : {};
          await this.ahead([
            {
              kind: auditKind,
              at: event.occurredAt,
              data: { ...decisionOf(event), event: event._id },
              ...orgId,
            },
          ]);
        }
      });
      this.continuity.registerFactCheck((since) => this.remembered(since));
    }
    if (this.config.jobs.runner) {
      this.continuity.onConfirmed(() => this.copy());
    }
  }

  register(source: LedgerSource) {
    this.sources.push(source);
  }

  private get purgeAfterMs() {
    return this.config.safety.retentionDays * dayMs;
  }

  private async *decisions(from: Date) {
    const events = this.audit.auditEvents.find(
      { occurredAt: { $gte: from }, action: { $in: actions } },
      // Never one that a failover could still take back.
      { sort: { occurredAt: 1 }, readConcern: 'majority' },
    );
    for await (const event of events) {
      yield {
        _id: event._id,
        ...(event.scope === 'workspace' && { orgId: event.orgId }),
        at: event.occurredAt,
        data: decisionOf(event),
      };
    }
  }

  /** Whether the latest decisions in the ledger are in the database too. */
  private async remembered(since: Date) {
    const latest = await this.ledger.facts
      .find(
        { kind: auditKind, at: { $gte: since }, ahead: { $exists: false } },
        { sort: { at: -1 }, limit: compared, projection: { _id: 1 } },
      )
      .toArray();
    const ids = latest.map(({ _id }) => _id.slice(auditKind.length + 1));
    return (
      (await this.audit.auditEvents.countDocuments({ _id: { $in: ids } })) === new Set(ids).size
    );
  }

  /**
   * Writes one fact now, for good. It throws unless the ledger has it and belongs to this
   * database: only then may anyone be told that something is deleted. Without a ledger, which only
   * a server on a developer's machine may be, there is nothing to write.
   *
   * Once a recovery has been announced it is written as well, and still throws: what someone asked
   * for in the last moments of a database must not go with it.
   *
   * `recoveryLevel`: what a release has to know about safety to repeat this after a restore. From
   * then on, earlier ones can't finish a recovery.
   */
  async keep(
    fact: Omit<LedgerFact, 'purgeAt' | 'ahead'>,
    { recoveryLevel }: { recoveryLevel?: number } = {},
  ) {
    if (!this.ledger.configured) {
      return;
    }
    try {
      const own = this.continuity.trusted && this.continuity.deployment;
      const bound =
        own && (await this.ledger.deployments.findOne({ _id: 'deployment', databaseId: own }));
      if (!bound) {
        throw new Error('The ledger isn’t bound to this database.');
      }
      if (recoveryLevel && recoveryLevel > (bound.recoveryLevel ?? 0)) {
        await this.ledger.fence(recoveryLevel);
      }
      await this.ledger.facts.replaceOne(
        { _id: fact._id },
        { ...fact, purgeAt: new Date(fact.at.getTime() + this.purgeAfterMs) },
        { upsert: true },
      );
      if (bound.recovery) {
        throw new Error('A recovery has begun.');
      }
    } catch (error) {
      this.logger.warn({ event: 'ledger_unreachable', ...describeError(error) });
      throw new LedgerUnavailable({ cause: error });
    }
  }

  /**
   * Writes down changes that are about to be stored, in their transaction. Unless they are
   * `required`, they go on when the ledger is away: a key is revoked, and someone is
   * unsubscribed, whatever happens to it. The next copy makes up for it. If the database is lost
   * before that, it was never closed, and a recovery believes nothing the backup says about access.
   */
  async ahead(facts: readonly AheadFact[], { required = false } = {}) {
    const now = new Date();
    if (!this.ledger.configured || facts.length === 0) {
      return;
    }
    if (!required && (now.getTime() < this.restUntil || !this.continuity.trusted)) {
      return;
    }
    try {
      if (!this.continuity.trusted) {
        throw new Error('The ledger isn’t bound to this database.');
      }
      await this.ledger.facts.insertMany(
        facts.map((fact) => ({
          ...fact,
          _id: `ahead:${randomUUID()}`,
          ahead: now,
          purgeAt: new Date(fact.at.getTime() + this.purgeAfterMs),
        })),
        { ordered: false },
      );
    } catch (error) {
      this.restUntil = Date.now() + restMs;
      this.logger.warn({ event: 'ledger_unreachable', ...describeError(error) });
      if (required) {
        throw new LedgerUnavailable({ cause: error });
      }
    }
  }

  /** Writes down what the ledger covers from now on, and keeps facts longer if asked to. */
  private async terms(deployment: LedgerDeployment, now: Date) {
    const { retentionDays, deletionsFrom, optOutsFrom } = deployment;
    const { retentionDays: wanted, optOuts } = this.config.safety;
    const before = retentionDays ?? formerRetentionDays;
    if (wanted > before) {
      await this.ledger.facts.updateMany({}, [
        { $set: { purgeAt: { $max: ['$purgeAt', { $add: ['$at', wanted * dayMs] }] } } },
      ]);
    }
    if (!optOuts && optOutsFrom) {
      await this.ledger.facts.deleteMany({ kind: optOutKind });
    }
    if (retentionDays === wanted && deletionsFrom && optOuts === (optOutsFrom !== undefined)) {
      return;
    }
    await this.ledger.deployments.updateOne(
      { _id: 'deployment' },
      {
        $set: {
          retentionDays: wanted,
          deletionsFrom: deletionsFrom ?? now,
          ...(optOuts && { optOutsFrom: optOutsFrom ?? now }),
        },
        // What expired under a shorter period can't be brought back.
        ...(wanted > before && {
          $max: this.ledger.coverBegins(deployment, new Date(now.getTime() - before * dayMs)),
        }),
        ...(!optOuts && { $unset: { optOutsFrom: true } }),
      },
    );
  }

  /** Copies everything since the last time, and then says how far it got. */
  async copy(now = new Date()) {
    const deployment = await this.ledger.deployments.findOne({ _id: 'deployment' });
    if (!deployment) {
      return;
    }
    await this.terms(deployment, now);
    const from = new Date(deployment.copiedThrough.getTime() - overlapMs);
    for (const { kind, changed } of this.sources) {
      let waiting: LedgerFact[] = [];
      const write = async () => {
        if (waiting.length > 0) {
          await this.ledger.facts.bulkWrite(
            waiting.map((fact) => ({
              replaceOne: { filter: { _id: fact._id }, replacement: fact, upsert: true },
            })),
            { ordered: false },
          );
          for (const fact of waiting) {
            this.written.set(fact._id, fact.at.getTime());
          }
          waiting = [];
        }
      };
      for await (const { _id, ...rest } of changed(from)) {
        const fact: LedgerFact = {
          ...rest,
          _id: `${kind}:${_id}`,
          kind,
          purgeAt: new Date(rest.at.getTime() + this.purgeAfterMs),
        };
        if (this.written.get(fact._id) !== fact.at.getTime()) {
          waiting.push(fact);
        }
        if (waiting.length >= batch) {
          await write();
        }
      }
      await write();
    }
    await this.ledger.deployments.updateOne(
      { _id: 'deployment', databaseId: deployment.databaseId },
      {
        $max: { copiedThrough: now },
        ...(this.config.safety.optOuts && {
          $set: { [`optOutKeys.${ledgerKeyId(this.config.safety.secrets[0] ?? '')}`]: now },
        }),
      },
    );
    // Whatever they announced has been stored and copied by now, or never will be.
    await this.ledger.facts.deleteMany({
      ahead: { $lt: new Date(now.getTime() - 2 * overlapMs) },
    });
    for (const [id, at] of this.written) {
      if (at < from.getTime()) {
        this.written.delete(id);
      }
    }
  }
}
