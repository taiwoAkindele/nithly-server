import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import type { AuditAction, AuditDetails } from '../audit/audit.repository.js';
import { AuditRepository } from '../audit/audit.repository.js';
import { Continuity } from './continuity.js';
import { type LedgerFact, LedgerRepository } from './ledger.repository.js';

/** What a module adds to the ledger: what changed since a time, whichever server changed it. */
export type LedgerSource = {
  kind: string;
  changed(from: Date): AsyncIterable<Omit<LedgerFact, 'kind' | 'purgeAt'>>;
};

/** A transaction commits after the time it writes down. MongoDB ends any within a minute. */
const overlapMs = 2 * 60_000;
const batch = 500;
const dayMs = 86_400_000;

/**
 * Decisions a backup would undo, with what a recovery needs to know of each. Everything else
 * that is audited stays in the main database: no names, no hostnames, no one's identity.
 */
export const auditKind = 'audit';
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
  'submission.deleted': [],
  'consent.withdrawn': [],
  'personal_data.deleted': [],
  'contact.marketing_changed': [],
  'contact.restricted': [],
  'contact.deleted': [],
  'contact.erased': [],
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
const pick = (details: AuditDetails | undefined, names: readonly string[]) =>
  Object.fromEntries(
    names.flatMap((name) => (details?.[name] === undefined ? [] : [[name, details[name]]])),
  );

/**
 * Keeps the ledger up to date by reading what changed, rather than by being told: a change made
 * by a server from before the ledger, or while it was away, is copied all the same.
 */
@Injectable()
export class LedgerCopy implements OnModuleInit {
  private readonly sources: LedgerSource[] = [];
  /** What this process has written lately, so the overlap isn't written again each time. */
  private readonly written = new Map<string, number>();

  constructor(
    private readonly ledger: LedgerRepository,
    private readonly audit: AuditRepository,
    private readonly continuity: Continuity,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    this.register({ kind: auditKind, changed: (from) => this.decisions(from) });
    if (this.config.jobs.runner) {
      this.continuity.onConfirmed(() => this.copy());
    }
  }

  register(source: LedgerSource) {
    this.sources.push(source);
  }

  private async *decisions(from: Date) {
    const events = this.audit.auditEvents.find(
      { occurredAt: { $gte: from }, action: { $in: actions } },
      { sort: { occurredAt: 1 } },
    );
    for await (const event of events) {
      const { _id, action, resource, occurredAt, details } = event;
      yield {
        _id,
        ...(event.scope === 'workspace' && { orgId: event.orgId }),
        at: occurredAt,
        data: {
          action,
          resource: resource.id,
          details: pick(details, kept[action] ?? []),
        },
      };
    }
  }

  /** Copies everything since the last time, and then says how far it got. */
  async copy(now = new Date()) {
    const deployment = await this.ledger.deployments.findOne({ _id: 'deployment' });
    if (!deployment) {
      return;
    }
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
          purgeAt: new Date(rest.at.getTime() + this.config.safety.retentionDays * dayMs),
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
      { $max: { copiedThrough: now } },
    );
    for (const [id, at] of this.written) {
      if (at < from.getTime()) {
        this.written.delete(id);
      }
    }
  }
}
