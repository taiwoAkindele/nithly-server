import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database } from '../../database/database.js';
import { crossTenant, systemScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { MailRecord } from '../../platform/mail/mail-record.js';
import { EmailContinuity } from './email-continuity.js';
import { EmailDays } from './email-days.js';
import { type LimitChanges, limitProblem, withLimits } from './email-limits.js';
import { EmailOutlet } from './email-outlet.js';
import { EmailPolicy } from './email-policy.js';
import { platformOwner, sourceOwner } from './email-time.js';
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
  | { action: 'open' | 'select' }
  | { action: 'pause'; reason: string }
  | { action: 'resume'; found: string }
  /** A backup was restored, or it wasn't; and every workspace was checked after one. */
  | { action: 'restored' | 'not-restored' | 'all-checked' }
  | { action: 'limits'; set: LimitChanges };

const historyKept = 100;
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
    private readonly continuity: EmailContinuity,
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
      this.mail.problems('account', now),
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
      settings,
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

  /** Emails begun and not settled, for a restore: see `restored`. */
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
      return {
        sources: {
          ...current?.sources,
          [workflowId]: { ...rest, hold: { reason: change.reason, at: now, ...operator } },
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
            set = await this.sourceChange(current, change, workflowId, now, operator, session);
          } else {
            set.hold = { reason: change.reason, at: now, ...operator };
          }
          break;
        case 'release':
          if (workflowId) {
            set = await this.sourceChange(current, change, workflowId, now, operator, session);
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
      case 'open':
      case 'select':
        next.access = change.action === 'open' ? 'everyone' : 'selected';
        return next;
      case 'pause':
        next.paused = { reason: change.reason, at: now, ...operator };
        return next;
      case 'restored':
        next.restoredAt = now;
        next.paused = { reason: 'database_restored', at: now, ...operator };
        return this.continuity.accept(next, now);
      case 'not-restored':
        return this.continuity.accept(next, now);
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

  /** What has to be so before emails start again for everyone. */
  private async requireRecovered(
    settings: EmailSettings,
    now: Date,
    waiting: (before: Date) => Promise<number>,
  ) {
    if (settings.unverified) {
      throw new ControlRefused(
        'First say whether a backup was restored, with the restored or not-restored action.',
      );
    }
    if (
      settings.paused?.reason === 'database_restored' &&
      (await waiting(settings.restoredAt ?? now)) > 0
    ) {
      throw new ControlRefused(
        'Some emails from before the restore aren’t settled yet. Leave the server running until none are left, then resume.',
      );
    }
    const limits = this.policy.limits(settings);
    const { shared } = await this.outlet.capacity(limits, now);
    if (shared && (await this.mail.problems('account', now)).length > 0) {
      throw new ControlRefused(
        'Sign-in email isn’t getting through on the same provider account. Put that right first.',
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
    if (change.action === 'resume' && before.paused) {
      await this.requireRecovered(before, now, waiting);
    }
    await this.db.transaction(async (session) => {
      const current = await this.policy.settings(session);
      if (change.action === 'limits') {
        const after = this.policy.limits(withLimits(current, change.set));
        const problem = limitProblem(change.set, after);
        if (problem) {
          throw new ControlRefused(problem);
        }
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
          { reason: 'blocked', at: now },
          { upsert: true, session },
        );
      } else {
        await this.repository.suppressions.deleteMany(
          { _id: { $in: this.recipients.ids(email) }, reason: 'blocked' },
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
