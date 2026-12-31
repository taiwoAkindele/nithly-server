import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database } from '../../database/database.js';
import { crossTenant, systemScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { MailCapacity } from '../../platform/mail/mail-capacity.js';
import { mailLimitsOf } from '../../platform/mail/mail-limits.js';
import { MailRecord } from '../../platform/mail/mail-record.js';
import { Recovery } from '../../platform/safety/recovery.js';
import { EmailDays } from './email-days.js';
import { type LimitChanges, limitProblem, withLimits, withMailLimits } from './email-limits.js';
import { EmailOutlet } from './email-outlet.js';
import { EmailPolicy } from './email-policy.js';
import { dayMs, platformOwner, sourceOwner } from './email-time.js';
import {
  type EmailSettings,
  type EmailWorkspace,
  MessagingRepository,
  settingsId,
} from './messaging.repository.js';
import { Recipients } from './recipients.js';

/** Refuses an operator's request without changing anything. Fixed sentences, safe to show. */
export class ControlRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ControlRefused';
  }
}

export type Operator = { by: string; reference: string };
/** Starting again always says what was found to be wrong, as a code: nobody lifts a stop blind. */
export type WorkspaceChange =
  | { action: 'allow' | 'disallow' | 'checked' }
  | { action: 'hold'; reason: string; workflowId?: string }
  | { action: 'release'; found: string; workflowId?: string }
  /** Null: whatever applies to everyone. */
  | { action: 'limit'; daily: number | null };
export type PlatformChange =
  /** Turns it on for the first time, once everything it needs is in place. */
  | { action: 'start' }
  | { action: 'open' | 'select' }
  | { action: 'pause'; reason: string }
  | { action: 'resume'; found: string }
  /** Every workspace was checked after a backup was restored. */
  | { action: 'all-checked' }
  | { action: 'limits'; set: LimitChanges };

const historyKept = 100;
/** How long a lifted block is kept, for the ledger to hear of it. */
const liftedMs = 90 * dayMs;
const withHistory = (
  settings: EmailSettings,
  decision: NonNullable<EmailSettings['history']>[number],
): EmailSettings => ({
  ...settings,
  history: [...(settings.history ?? []), decision].slice(-historyKept),
});

/**
 * Support's controls over email from businesses, which apply at once and need no deployment.
 * Every one is recorded with who made it and why: a workspace's in its audit trail, everyone's
 * with the settings.
 */
@Injectable()
export class EmailControl {
  constructor(
    private readonly repository: MessagingRepository,
    private readonly workspaces: WorkspacesRepository,
    private readonly policy: EmailPolicy,
    private readonly recovery: Recovery,
    private readonly provider: MailCapacity,
    private readonly outlet: EmailOutlet,
    private readonly days: EmailDays,
    private readonly mail: MailRecord,
    private readonly recipients: Recipients,
    private readonly audit: AuditService,
    private readonly db: Database,
  ) {}

  /** What applies to everyone, and who is an exception to it. */
  async overview(now = new Date()) {
    const settings = await this.policy.settings();
    const limits = this.policy.limits(settings);
    const [capacity, lately, signIn, exceptions, unanswered] = await Promise.all([
      this.outlet.capacity(limits, now),
      this.days.lately(platformOwner, now, settings.reviewed),
      this.mail.signInProblems(now),
      this.repository
        .workspaces(crossTenant('support_tool'))
        .find(
          {
            $or: [
              { allowed: { $exists: true } },
              { hold: { $exists: true } },
              { sourceHeldAt: { $exists: true } },
              { dailyLimit: { $exists: true } },
            ],
          },
          { limit: 1_000 },
        )
        .toArray(),
      this.unanswered(),
    ]);
    return {
      configured: this.policy.configured,
      started: this.policy.started(settings),
      settings,
      accountLimits: await this.provider.limits(),
      accountUsage: await this.provider.used(now),
      limits,
      usage: { today: capacity.daily, month: capacity.monthly },
      lately,
      signInEmail: signIn,
      unanswered,
      workspaces: exceptions.map((workspace) => {
        const { orgId, allowed, hold, dailyLimit } = workspace;
        const workflows = this.heldSources(workspace);
        return {
          orgId,
          ...(allowed !== undefined && { allowed }),
          ...(hold && { hold }),
          ...(workflows.length > 0 && { workflowsHeld: workflows }),
          ...(dailyLimit !== undefined && { dailyLimit }),
          ...(this.policy.state({ settings: { ...settings, access: 'everyone' }, workspace })
            .reason === 'restore_check' && { toCheck: true }),
        };
      }),
    };
  }

  private heldSources(workspace: EmailWorkspace | null) {
    return Object.entries(workspace?.sources ?? {}).flatMap(([workflowId, { hold }]) =>
      hold ? [{ workflowId, ...hold }] : [],
    );
  }

  /** Emails begun and not settled, for a restore. */
  private unanswered() {
    return this.repository
      .messages(crossTenant('support_tool'))
      .countDocuments({ status: 'sending' }, { limit: 10_000 });
  }

  async workspace(orgId: string, now = new Date()) {
    const scope = systemScope(orgId, 'support_tool');
    if (!(await this.workspaces.organizations(scope).findOne({}, { projection: { _id: 1 } }))) {
      throw new ControlRefused('There is no such workspace.');
    }
    const policy = await this.policy.read(scope);
    const [today, lately] = await Promise.all([
      this.days.on(orgId, now),
      this.days.lately(orgId, now, policy.workspace?.reviewed),
    ]);
    const workflows = this.heldSources(policy.workspace);
    return {
      orgId,
      ...this.policy.state(policy),
      dailyLimit: this.policy.workspaceDaily(policy, now),
      today: today.emails,
      lately,
      ...(policy.workspace?.hold && { hold: policy.workspace.hold }),
      ...(workflows.length > 0 && { workflowsHeld: workflows }),
    };
  }

  /** One workflow's emails, stopped or started again. */
  private async sourceChange(
    orgId: string,
    current: EmailWorkspace | null,
    change: Extract<WorkspaceChange, { action: 'hold' | 'release' }>,
    workflowId: string,
    now: Date,
    operator: Operator,
    session: ClientSession,
  ): Promise<Partial<EmailWorkspace>> {
    const known = current?.sources?.[workflowId];
    const { hold, ...rest } = known ?? {};
    if (change.action === 'hold') {
      // Its form too, so a copy of the workflow doesn't go on in its place.
      const last = await this.repository
        .messages(systemScope(orgId, 'support_tool'))
        .findOne({ sourceId: workflowId }, { session, sort: { createdAt: -1 } });
      return {
        sources: {
          ...current?.sources,
          [workflowId]: {
            ...rest,
            hold: {
              reason: change.reason,
              at: now,
              ...operator,
              ...(last && { formId: last.formId }),
            },
          },
        },
        sourceHeldAt: now,
      };
    }
    if (!hold) {
      throw new ControlRefused('This workflow isn’t held.');
    }
    const reviewed = await this.days.snapshot(sourceOwner(workflowId), now, session);
    return { sources: { ...current?.sources, [workflowId]: { ...rest, reviewed } } };
  }

  async changeWorkspace(orgId: string, change: WorkspaceChange, operator: Operator) {
    const scope = systemScope(orgId, 'support_tool');
    const now = new Date();
    const workflowId = 'workflowId' in change ? change.workflowId : undefined;
    await this.db.transaction(async (session) => {
      if (!(await this.workspaces.organizations(scope).findOne({}, { session }))) {
        throw new ControlRefused('There is no such workspace.');
      }
      const workspaces = this.repository.workspaces(scope);
      const current = await workspaces.findOne({}, { session });
      let set: Partial<EmailWorkspace> = {};
      const unset: Partial<Record<keyof EmailWorkspace, true>> = {};
      switch (change.action) {
        case 'allow':
          set.allowed = true;
          // Deciding about it now is looking at it.
          set.checkedAt = now;
          break;
        case 'disallow':
          set.allowed = false;
          break;
        case 'checked':
          set.checkedAt = now;
          break;
        case 'hold':
          if (workflowId) {
            set = await this.sourceChange(
              orgId,
              current,
              change,
              workflowId,
              now,
              operator,
              session,
            );
          } else {
            set.hold = { reason: change.reason, at: now, ...operator };
          }
          break;
        case 'release':
          if (workflowId) {
            set = await this.sourceChange(
              orgId,
              current,
              change,
              workflowId,
              now,
              operator,
              session,
            );
            if (!Object.values(set.sources ?? {}).some(({ hold }) => hold)) {
              unset.sourceHeldAt = true;
            }
            break;
          }
          if (!current?.hold) {
            throw new ControlRefused('This workspace isn’t held.');
          }
          unset.hold = true;
          set.releasedAt = now;
          set.reviewed = await this.days.snapshot(orgId, now, session);
          if (current.hold.by === 'protection') {
            // Its emails did harm: it starts again at the limit of a new workspace.
            set.firstSentAt = now;
          }
          break;
        case 'limit':
          if (change.daily === null) {
            unset.dailyLimit = true;
          } else {
            set.dailyLimit = change.daily;
          }
      }
      await workspaces.updateOne(
        { _id: orgId },
        {
          ...(Object.keys(set).length > 0 && { $set: set }),
          ...(Object.keys(unset).length > 0 && { $unset: unset }),
        },
        { upsert: true, session },
      );
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: 'support',
        action:
          change.action === 'hold'
            ? 'email.sending_held'
            : change.action === 'release'
              ? 'email.sending_released'
              : 'email.sending_changed',
        resource: workflowId
          ? { type: 'workflow', id: workflowId }
          : { type: 'workspace', id: orgId },
        requestId: operator.reference,
        details: {
          change: change.action,
          operator: operator.by,
          ...(change.action === 'hold' && { reason: change.reason }),
          ...(change.action === 'release' && { found: change.found }),
          ...(change.action === 'limit' && { daily: change.daily }),
        },
      });
    });
  }

  private async platform(
    change: PlatformChange,
    current: EmailSettings,
    now: Date,
    operator: Operator,
    session: ClientSession,
  ): Promise<EmailSettings> {
    const next: EmailSettings = { ...current };
    switch (change.action) {
      case 'start':
        if (current.started) {
          throw new ControlRefused(
            'It was started before. To stop and resume it, use pause and resume.',
          );
        }
        next.started = { at: now, ...operator };
        return next;
      case 'open':
      case 'select':
        next.access = change.action === 'open' ? 'everyone' : 'selected';
        return next;
      case 'pause':
        next.paused = { reason: change.reason, at: now, ...operator };
        return next;

      case 'all-checked':
        if (!current.restoredAt) {
          throw new ControlRefused('No backup was restored, so there is nothing to check.');
        }
        next.checkedAt = now;
        return next;
      case 'resume':
        if (!current.paused) {
          throw new ControlRefused('Sending isn’t paused.');
        }
        delete next.paused;
        delete next.refused;
        next.reviewed = await this.days.snapshot(platformOwner, now, session);
        return next;
      case 'limits':
        return withLimits(current, change.set);
    }
  }

  /** What has to be so whenever emails begin to go, for the first time or again. */
  private async requireSafe(settings: EmailSettings, now: Date) {
    const { recovery, sameDatabase, ledger } = await this.recovery.status();
    if (recovery) {
      throw new ControlRefused(
        'Recovery after a restore isn’t finished. Finish it with support:recovery first.',
      );
    }
    if (this.policy.needsLedger && (!ledger || !sameDatabase)) {
      throw new ControlRefused(
        'The safety ledger doesn’t know this database yet. Check LEDGER_MONGODB_URI, and that a server has been running for a minute.',
      );
    }
    const { shared } = await this.outlet.capacity(this.policy.limits(settings), now);
    if (shared && (await this.mail.signInProblems(now)).length > 0) {
      throw new ControlRefused(
        'Sign-in email isn’t getting through on the same provider account. Put that right first.',
      );
    }
  }

  /** What has to be so besides before emails start again after a restore. */
  private async requireRecovered(
    settings: EmailSettings,
    found: string,
    now: Date,
    waiting: (before: Date) => Promise<number>,
  ) {
    const reason = settings.paused?.reason;
    if (reason === 'suppressions_unrecovered' && found !== 'suppressions_reviewed') {
      throw new ControlRefused(
        'Who asked to stop isn’t known for the time since the backup. Compare with the provider’s list and past requests, as the recovery runbook says, then resume with --found suppressions_reviewed.',
      );
    }
    if (
      (reason === 'database_restored' || reason === 'suppressions_unrecovered') &&
      (await waiting(settings.restoredAt ?? now)) > 0
    ) {
      throw new ControlRefused(
        'Some emails from before the restore aren’t settled yet. Leave the server running until none are left, then resume.',
      );
    }
  }

  /** `waiting`: work from before a restore that isn't settled yet, asked of whoever queues it. */
  async changePlatform(
    change: PlatformChange,
    operator: Operator,
    waiting: (before: Date) => Promise<number>,
  ) {
    const now = new Date();
    const before = await this.policy.settings();
    if (change.action === 'start') {
      if (!this.policy.configured) {
        throw new ControlRefused(
          'Set the CUSTOMER_EMAIL_ values as on the server, then try again.',
        );
      }
      await this.requireSafe(before, now);
    }
    if (change.action === 'resume' && before.paused) {
      await this.requireSafe(before, now);
      await this.requireRecovered(before, change.found, now, waiting);
    }
    await this.db.transaction(async (session) => {
      const current = await this.policy.settings(session);
      if (change.action === 'limits') {
        const after = this.policy.limits(withLimits(current, change.set));
        const mailLimits = withMailLimits(await this.provider.chosen(session), change.set);
        const problem = limitProblem(change.set, after, mailLimitsOf(mailLimits));
        if (problem) {
          throw new ControlRefused(problem);
        }
        await this.provider.setLimits(mailLimits, session);
      }
      const next = await this.platform(change, current, now, operator, session);
      const decision = {
        action: change.action,
        at: now,
        ...operator,
        ...('reason' in change && { value: change.reason }),
        ...('found' in change && { value: change.found }),
        ...(change.action === 'limits' && {
          value: Object.entries(change.set)
            .map(([name, value]) => `${name}=${value ?? 'default'}`)
            .join(' '),
        }),
      };
      await this.repository.settings.replaceOne({ _id: settingsId }, withHistory(next, decision), {
        upsert: true,
        session,
      });
    });
  }

  /**
   * Keeps an address from getting any of these emails, or lifts that. Who did it is recorded; the
   * address isn't kept anywhere.
   */
  async block(email: string, blocked: boolean, operator: Operator) {
    const now = new Date();
    await this.db.transaction(async (session) => {
      if (blocked) {
        await this.repository.suppressions.replaceOne(
          { _id: this.recipients.id(email) },
          { reason: 'blocked', at: now, changedAt: now },
          { upsert: true, session },
        );
      } else {
        await this.repository.suppressions.updateMany(
          { _id: { $in: this.recipients.ids(email) }, reason: 'blocked' },
          {
            $set: {
              lifted: true,
              changedAt: now,
              purgeAt: new Date(now.getTime() + liftedMs),
            },
          },
          { session },
        );
      }
      const current = await this.policy.settings(session);
      const action = blocked ? 'block-address' : 'unblock-address';
      await this.repository.settings.replaceOne(
        { _id: settingsId },
        withHistory(current, { action, at: now, ...operator }),
        { upsert: true, session },
      );
    });
  }
}
