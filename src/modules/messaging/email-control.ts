import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database } from '../../database/database.js';
import { crossTenant, systemScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { EmailDays } from './email-days.js';
import { EmailPolicy, settingsId } from './email-policy.js';
import { platformOwner } from './email-time.js';
import {
  type EmailSettings,
  type EmailWorkspace,
  MessagingRepository,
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
export type WorkspaceChange =
  | { action: 'allow' | 'disallow' | 'release' }
  | { action: 'hold'; reason: string }
  /** Null: whatever applies to everyone. */
  | { action: 'limit'; daily: number | null };
export type PlatformChange =
  | { action: 'open' | 'select' }
  | { action: 'pause'; reason: string }
  | { action: 'resume' }
  | { action: 'restored' }
  | { action: 'limits'; daily?: number | null; monthly?: number | null; workspace?: number | null };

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
    private readonly days: EmailDays,
    private readonly recipients: Recipients,
    private readonly audit: AuditService,
    private readonly db: Database,
  ) {}

  /** What applies to everyone, and who is an exception to it. */
  async overview(now = new Date()) {
    const settings = await this.policy.settings();
    const [today, month, lately, exceptions] = await Promise.all([
      this.days.on(platformOwner, now),
      this.days.inMonth(now),
      this.days.lately(platformOwner, now, settings.reviewed),
      this.repository
        .workspaces(crossTenant('support_tool'))
        .find(
          {
            $or: [
              { allowed: { $exists: true } },
              { hold: { $exists: true } },
              { dailyLimit: { $exists: true } },
            ],
          },
          { limit: 1_000 },
        )
        .toArray(),
    ]);
    return {
      configured: this.policy.configured,
      settings,
      usage: { today: today.all, month },
      lately,
      unanswered: await this.unanswered(),
      workspaces: exceptions.map(({ orgId, allowed, hold, dailyLimit }) => ({
        orgId,
        ...(allowed !== undefined && { allowed }),
        ...(hold && { hold }),
        ...(dailyLimit !== undefined && { dailyLimit }),
      })),
    };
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
    return {
      orgId,
      ...this.policy.state(policy),
      dailyLimit: this.policy.limits(policy, now).workspaceDaily,
      today: today.emails,
      lately,
      ...(policy.workspace?.hold && { hold: policy.workspace.hold }),
    };
  }

  async changeWorkspace(orgId: string, change: WorkspaceChange, operator: Operator) {
    const scope = systemScope(orgId, 'support_tool');
    const now = new Date();
    await this.db.transaction(async (session) => {
      if (!(await this.workspaces.organizations(scope).findOne({}, { session }))) {
        throw new ControlRefused('There is no such workspace.');
      }
      const workspaces = this.repository.workspaces(scope);
      const current = await workspaces.findOne({}, { session });
      const set: Partial<EmailWorkspace> = {};
      const unset: Partial<Record<keyof EmailWorkspace, true>> = {};
      switch (change.action) {
        case 'allow':
        case 'disallow':
          set.allowed = change.action === 'allow';
          break;
        case 'hold':
          set.hold = { reason: change.reason, at: now, ...operator };
          break;
        case 'release':
          if (!current?.hold) {
            throw new ControlRefused('This workspace isn’t held.');
          }
          unset.hold = true;
          set.reviewed = await this.days.snapshot(orgId, now, session);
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
        resource: { type: 'workspace', id: orgId },
        requestId: operator.reference,
        details: {
          change: change.action,
          operator: operator.by,
          ...(change.action === 'hold' && { reason: change.reason }),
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
        return next;
      case 'resume':
        if (!current.paused) {
          throw new ControlRefused('Sending isn’t paused.');
        }
        delete next.paused;
        next.reviewed = await this.days.snapshot(platformOwner, now, session);
        return next;
      case 'limits':
        for (const [key, value] of [
          ['dailyLimit', change.daily],
          ['monthlyLimit', change.monthly],
          ['workspaceDailyLimit', change.workspace],
        ] as const) {
          if (value === null) {
            delete next[key];
          } else if (value !== undefined) {
            next[key] = value;
          }
        }
        return next;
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
    if (change.action === 'resume' && before.paused?.reason === 'database_restored') {
      const left = await waiting(before.restoredAt ?? now);
      if (left > 0) {
        throw new ControlRefused(
          'Some emails from before the restore aren’t settled yet. Leave the server running until none are left, then resume.',
        );
      }
    }
    await this.db.transaction(async (session) => {
      const current = await this.policy.settings(session);
      const next = await this.platform(change, current, now, operator, session);
      const decision = {
        action: change.action,
        at: now,
        ...operator,
        ...('reason' in change && { value: change.reason }),
        ...(change.action === 'limits' && {
          value: [change.daily, change.monthly, change.workspace].map(String).join('/'),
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
