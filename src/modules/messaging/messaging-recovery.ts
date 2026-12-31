import { Injectable, type OnModuleInit } from '@nestjs/common';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database } from '../../database/database.js';
import { crossTenant, systemScope } from '../../platform/access/scopes.js';
import { MailCapacity } from '../../platform/mail/mail-capacity.js';
import { LedgerCopy } from '../../platform/safety/ledger-copy.js';
import type { LedgerFact } from '../../platform/safety/ledger.repository.js';
import {
  type Decided,
  latestBy,
  Recovery,
  type RecoveryContext,
  type RecoveryResult,
  resourcesOf,
} from '../../platform/safety/recovery.js';
import { EmailPolicy } from './email-policy.js';
import { dayMs } from './email-time.js';
import {
  type EmailSettings,
  type EmailStop,
  type EmailSuppression,
  MessagingRepository,
  settingsId,
} from './messaging.repository.js';

type StopFact = Pick<EmailStop, 'source'>;
type SuppressionFact = Pick<EmailSuppression, 'reason' | 'lifted' | 'purgeAt'> & { at: Date };
/** What support chose for everyone. What the provider last said isn't a choice. */
const chosen = [
  'access',
  'started',
  'paused',
  'dailyLimit',
  'monthlyLimit',
  'workspaceDailyLimit',
  'limits',
] as const;
type SettingsFact = {
  settings: Partial<Pick<EmailSettings, (typeof chosen)[number]>>;
  mailLimits: Awaited<ReturnType<MailCapacity['chosen']>>;
};

/**
 * What the ledger remembers of customer email, and what is done with it after a restore: people
 * who asked to stop are left alone again, what was stopped is stopped again, and everything
 * waits until support resumes it.
 */
@Injectable()
export class MessagingRecovery implements OnModuleInit {
  private lastSettings: { at: Date; content: string } | undefined;

  constructor(
    private readonly repository: MessagingRepository,
    private readonly workspaces: WorkspacesRepository,
    private readonly policy: EmailPolicy,
    private readonly capacity: MailCapacity,
    private readonly db: Database,
    private readonly ledger: LedgerCopy,
    private readonly recovery: Recovery,
  ) {}

  onModuleInit() {
    this.ledger.register({ kind: 'email_stop', changed: (from) => this.stopsSince(from) });
    this.ledger.register({
      kind: 'email_suppression',
      changed: (from) => this.suppressionsSince(from),
    });
    this.ledger.register({ kind: 'email_settings', changed: () => this.settingsNow() });
    this.recovery.register({ name: 'email', reconcile: (context) => this.reconcile(context) });
  }

  private async *stopsSince(from: Date) {
    const stops = this.repository
      .stops(crossTenant('ledger_copy'))
      .find({ at: { $gte: from } }, { sort: { at: 1 } });
    for await (const { _id, orgId, at, source } of stops) {
      yield { _id, orgId, at, data: { source } satisfies StopFact };
    }
  }

  private async *suppressionsSince(from: Date) {
    // An earlier server doesn't write down when: what it adds counts as changed now.
    await this.repository.suppressions.updateMany(
      { changedAt: { $exists: false } },
      { $set: { changedAt: new Date() } },
    );
    const changed = this.repository.suppressions.find(
      { changedAt: { $gte: from } },
      { sort: { changedAt: 1 } },
    );
    for await (const { _id, reason, at, changedAt, lifted, purgeAt } of changed) {
      yield {
        _id,
        at: changedAt ?? at,
        data: {
          reason,
          at,
          ...(lifted && { lifted }),
          ...(purgeAt && { purgeAt }),
        } satisfies SuppressionFact,
      };
    }
  }

  /** One fact, written when it changes and once a day, so it is never the first to expire. */
  private async *settingsNow() {
    const settings = await this.policy.settings();
    const data: SettingsFact = {
      settings: Object.fromEntries(
        chosen.flatMap((name) => (settings[name] === undefined ? [] : [[name, settings[name]]])),
      ),
      mailLimits: await this.capacity.chosen(),
    };
    const content = JSON.stringify(data);
    const now = new Date();
    if (
      this.lastSettings?.content !== content ||
      now.getTime() - this.lastSettings.at.getTime() > dayMs
    ) {
      this.lastSettings = { at: now, content };
    }
    yield { _id: 'everyone', at: this.lastSettings.at, data };
  }

  private async restoreStops(facts: AsyncIterable<LedgerFact>) {
    let restored = 0;
    for await (const { _id, orgId, at, data } of facts) {
      if (!orgId) {
        continue;
      }
      const { source } = data as StopFact;
      const { upsertedCount } = await this.repository
        .stops(systemScope(orgId, 'recovery'))
        .updateOne(
          { _id: _id.slice(_id.indexOf(':') + 1) },
          { $setOnInsert: { at, source } },
          { upsert: true },
        );
      restored += upsertedCount;
    }
    return restored;
  }

  private async restoreSuppressions(facts: AsyncIterable<LedgerFact>) {
    let restored = 0;
    for await (const { _id, at: changedAt, data } of facts) {
      const id = _id.slice(_id.indexOf(':') + 1);
      const { reason, at, lifted, purgeAt } = data as SuppressionFact;
      const known = await this.repository.suppressions.findOne({ _id: id });
      if (known?.changedAt && known.changedAt >= changedAt) {
        continue;
      }
      await this.repository.suppressions.replaceOne(
        { _id: id },
        { reason, at, changedAt, ...(lifted && { lifted }), ...(purgeAt && { purgeAt }) },
        { upsert: true },
      );
      restored += 1;
    }
    return restored;
  }

  /** Stops, for each workspace and workflow, whatever was stopped since the backup. */
  private async restoreHolds(decided: readonly Decided[], now: Date) {
    let held = 0;
    const lifted: string[] = [];
    const decisions = latestBy(decided, ['email.sending_held', 'email.sending_released']);
    for (const [id, { action, orgId, at, details }] of decisions) {
      if (!orgId) {
        continue;
      }
      if (action === 'email.sending_released') {
        // Lifted since. It stays as the backup has it until support looks at it.
        lifted.push(id);
        continue;
      }
      const scope = systemScope(orgId, 'recovery');
      if (!(await this.workspaces.organizations(scope).findOne({}, { projection: { _id: 1 } }))) {
        continue;
      }
      const hold = { reason: String(details['reason'] ?? 'unknown'), at, by: 'recovery' };
      const { modifiedCount, upsertedCount } = await this.repository
        .workspaces(scope)
        .updateOne(
          { _id: orgId },
          id === orgId
            ? { $set: { hold } }
            : { $set: { [`sources.${id}.hold`]: hold, sourceHeldAt: now } },
          { upsert: true },
        );
      held += modifiedCount + upsertedCount;
    }
    return { held, lifted };
  }

  /** Whether a workspace may send, and its own limit, as last decided. */
  private async restoreChoices(decided: readonly Decided[]) {
    let changed = 0;
    const changes = decided.filter(({ action }) => action === 'email.sending_changed');
    const last = (names: readonly string[]) =>
      latestBy(
        changes.filter(({ details }) => names.includes(String(details['change']))),
        ['email.sending_changed'],
      );
    for (const [orgId, { details }] of last(['allow', 'disallow'])) {
      if (details['change'] === 'disallow') {
        await this.repository
          .workspaces(systemScope(orgId, 'recovery'))
          .updateOne({ _id: orgId }, { $set: { allowed: false } }, { upsert: true });
        changed += 1;
      }
    }
    for (const [orgId, { details }] of last(['limit'])) {
      const { daily } = details;
      if (typeof daily === 'number') {
        await this.repository
          .workspaces(systemScope(orgId, 'recovery'))
          .updateOne({ _id: orgId }, { $set: { dailyLimit: daily } }, { upsert: true });
        changed += 1;
      }
    }
    return changed;
  }

  private async reconcile(context: RecoveryContext): Promise<RecoveryResult> {
    const { complete, decided, now, reference } = context;
    const stops = await this.restoreStops(context.facts('email_stop'));
    const suppressions = await this.restoreSuppressions(context.facts('email_suppression'));
    const { held, lifted } = await this.restoreHolds(decided, now);
    const choices = await this.restoreChoices(decided);
    const replyAddresses = await this.repository
      .replyAddresses(crossTenant('recovery'))
      .deleteMany({ _id: { $in: resourcesOf(decided, 'email.reply_address_removed') } });

    let known: SettingsFact | undefined;
    for await (const { data } of context.facts('email_settings')) {
      known = data as SettingsFact;
    }
    await this.db.transaction(async (session) => {
      const current = await this.policy.settings(session);
      const after: EmailSettings = { ...current, ...known?.settings, _id: settingsId };
      const wasPaused = known?.settings.paused ?? current.paused;
      after.access =
        current.access === 'selected' || known?.settings.access === 'selected'
          ? 'selected'
          : 'everyone';
      // Whatever came in before now may have been answered by email already.
      after.restoredAt = now;
      // With all that was decided since put back, no workspace needs a look of its own.
      if (complete) {
        after.checkedAt = now;
      }
      after.paused = {
        reason: complete ? 'database_restored' : 'suppressions_unrecovered',
        at: now,
        by: 'recovery',
        reference,
      };
      const note = {
        action: 'restored',
        at: now,
        by: 'recovery',
        reference,
        ...(wasPaused && { value: `was_paused:${wasPaused.reason}` }),
      };
      after.history = [...(current.history ?? []), note].slice(-100);
      await this.repository.settings.replaceOne({ _id: settingsId }, after, {
        upsert: true,
        session,
      });
      if (known) {
        await this.capacity.setLimits(known.mailLimits, session);
      }
    });
    return {
      done: {
        emailStopsRestored: stops,
        blockedAddressesRestored: suppressions,
        emailHoldsRestored: held,
        emailChoicesRestored: choices,
        replyAddressesRemoved: replyAddresses.deletedCount,
      },
      review: { emailHoldsLiftedSince: lifted },
    };
  }
}
