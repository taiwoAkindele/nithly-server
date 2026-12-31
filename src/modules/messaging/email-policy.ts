import { Inject, Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { type Config, CONFIG } from '../../config/config.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { crossTenant, type WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Logger } from '../../platform/logging/logger.js';
import { EmailDays } from './email-days.js';
import { type LimitValues, limitsOf } from './email-limits.js';
import {
  type Counts,
  platformProblem,
  sourceProblem,
  workspaceProblem,
} from './email-protection.js';
import { dayMs, platformOwner, sourceOwner } from './email-time.js';
import {
  type EmailSettings,
  type EmailWorkspace,
  MessagingRepository,
  type SendingState,
  settingsId,
  type SourceHold,
} from './messaging.repository.js';

export type Policy = { settings: EmailSettings; workspace: EmailWorkspace | null };

/** Whether businesses may email the people who respond to them, and how much. */
@Injectable()
export class EmailPolicy {
  constructor(
    private readonly repository: MessagingRepository,
    private readonly days: EmailDays,
    private readonly workspaces: WorkspacesRepository,
    private readonly audit: AuditService,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** This server is set up to send such email. A tool sees that too, though it never sends. */
  get configured() {
    const { provider, sender } = this.config.customerEmail;
    return Boolean(provider && sender);
  }

  /** Real email goes only while the ledger remembers what a backup would forget. */
  get needsLedger() {
    return this.config.customerEmail.provider === 'resend';
  }

  /** Real email starts only when support has turned it on: see EmailControl. */
  started(settings: EmailSettings) {
    return !this.needsLedger || settings.started !== undefined;
  }

  async settings(session?: ClientSession): Promise<EmailSettings> {
    return (
      (await this.repository.settings.findOne({ _id: settingsId }, session ? { session } : {})) ?? {
        _id: settingsId,
        access: 'everyone',
      }
    );
  }

  async read(scope: WorkspaceScope, session?: ClientSession): Promise<Policy> {
    const settings = await this.settings(session);
    const workspace = await this.repository
      .workspaces(scope)
      .findOne({}, session ? { session } : {});
    return { settings, workspace };
  }

  state({ settings, workspace }: Policy): SendingState {
    if (!this.configured) {
      return { state: 'off', reason: null };
    }
    if (!this.started(settings)) {
      return { state: 'off', reason: 'not_started' };
    }
    const allowed =
      settings.access === 'everyone' ? workspace?.allowed !== false : workspace?.allowed === true;
    if (!allowed) {
      return { state: 'not_enabled', reason: null };
    }
    if (workspace?.hold) {
      return { state: 'held', reason: workspace.hold.reason };
    }
    if (settings.paused) {
      return { state: 'paused', reason: settings.paused.reason };
    }
    return this.unchecked({ settings, workspace })
      ? { state: 'held', reason: 'restore_check' }
      : { state: 'ready', reason: null };
  }

  /**
   * Restored from a backup, and nobody has looked at this workspace since. What it turned off
   * after the backup is on again, and only a person can find that out.
   */
  private unchecked({ settings, workspace }: Policy) {
    const checked = Math.max(
      settings.checkedAt?.getTime() ?? 0,
      workspace?.checkedAt?.getTime() ?? 0,
    );
    return settings.restoredAt !== undefined && checked < settings.restoredAt.getTime();
  }

  limits(settings: EmailSettings): LimitValues {
    const { limits, perSecond } = this.config.customerEmail;
    return limitsOf(settings, { ...limits, perSecond });
  }

  /** What one workspace may send in a day. */
  workspaceDaily({ settings, workspace }: Policy, now: Date) {
    const limits = this.limits(settings);
    // One of its workflows is stopped: a new one in its place doesn't start with a full limit.
    const isNew =
      !workspace?.firstSentAt ||
      Object.values(workspace.sources ?? {}).some(({ hold }) => hold) ||
      now.getTime() - workspace.firstSentAt.getTime() < limits['new-workspace-days'] * dayMs;
    return (
      workspace?.dailyLimit ??
      (isNew
        ? Math.min(limits['workspace-daily'], limits['new-workspace-daily'])
        : limits['workspace-daily'])
    );
  }

  /** Whether a workflow's emails are stopped, or another's that confirms the same form. */
  sourceStopped({ workspace }: Policy, { sourceId, formId }: { sourceId: string; formId: string }) {
    const sources = workspace?.sources ?? {};
    return (
      sources[sourceId]?.hold !== undefined ||
      Object.values(sources).some(
        ({ hold }) => hold?.formId !== undefined && hold.formId === formId,
      )
    );
  }

  /**
   * A workspace's first email, when another workspace of the same owner is stopped for harm: a
   * new workspace isn't a way around that. It stops this one's emails and nothing else, and only
   * before it has ever sent, until support has looked. True if it was stopped.
   */
  async holdRelated(scope: WorkspaceScope, now: Date, session: ClientSession) {
    const owners = await this.workspaces
      .memberships(scope)
      .find({ role: 'owner' }, { session, projection: { userId: 1 }, limit: 20 })
      .toArray();
    const across = crossTenant('email_protection');
    const others = await this.workspaces
      .memberships(across)
      .find(
        {
          userId: { $in: owners.map(({ userId }) => userId) },
          role: 'owner',
          orgId: { $ne: scope.orgId },
        },
        { session, projection: { orgId: 1 }, limit: 200 },
      )
      .toArray();
    const stopped = await this.repository.workspaces(across).findOne(
      {
        orgId: { $in: others.map(({ orgId }) => orgId) },
        'hold.at': { $exists: true },
        'hold.reason': { $ne: 'related_workspace' },
      },
      { session, projection: { _id: 1 } },
    );
    if (!stopped) {
      return false;
    }
    const reason = 'related_workspace';
    await this.repository
      .workspaces(scope)
      .updateOne(
        { _id: scope.orgId },
        { $set: { hold: { reason, at: now, by: 'protection' } } },
        { upsert: true, session },
      );
    const nothing: Counts = { emails: 0, bounced: 0, complained: 0 };
    await this.recordHold(scope, { type: 'workspace', id: scope.orgId }, reason, nothing, session);
    this.alert('workspace_held', reason, scope.orgId);
    return true;
  }

  /**
   * Stops what does harm, when what came back about its emails is bad enough: the workflow that
   * sent them, then its workspace, and everyone only when that isn't enough. Runs in the
   * transaction that counted it. Only support lifts any of them.
   */
  async protect(
    scope: WorkspaceScope,
    { sourceId, formId }: { sourceId?: string | undefined; formId?: string | undefined },
    now: Date,
    session: ClientSession,
  ) {
    const workspace = await this.repository.workspaces(scope).findOne({}, { session });
    if (!workspace) {
      return;
    }
    const known = sourceId ? workspace.sources?.[sourceId] : undefined;
    if (sourceId && !known?.hold) {
      const counts = await this.days.lately(sourceOwner(sourceId), now, known?.reviewed, session);
      const reason = sourceProblem(counts);
      if (reason) {
        const hold: SourceHold = { reason, at: now, by: 'protection', ...(formId && { formId }) };
        await this.repository
          .workspaces(scope)
          .updateOne(
            {},
            { $set: { [`sources.${sourceId}.hold`]: hold, sourceHeldAt: now } },
            { session },
          );
        workspace.sources = { ...workspace.sources, [sourceId]: { ...known, hold } };
        await this.recordHold(scope, { type: 'workflow', id: sourceId }, reason, counts, session);
        this.alert('workflow_held', reason, scope.orgId);
      }
    }
    if (!workspace.hold) {
      const counts = await this.days.lately(scope.orgId, now, workspace.reviewed, session);
      const held = Object.values(workspace.sources ?? {}).filter(
        ({ hold }) => hold && hold.at > (workspace.releasedAt ?? new Date(0)),
      ).length;
      const reason = workspaceProblem(counts, held);
      if (reason) {
        await this.repository
          .workspaces(scope)
          .updateOne({}, { $set: { hold: { reason, at: now, by: 'protection' } } }, { session });
        const resource = { type: 'workspace', id: scope.orgId } as const;
        await this.recordHold(scope, resource, reason, counts, session);
        this.alert('workspace_held', reason, scope.orgId);
      } else if (counts.complained > 0) {
        this.alert('workspace_watch', 'complaints', scope.orgId);
      }
    }
    await this.protectEveryone(now, session);
  }

  private recordHold(
    { orgId }: WorkspaceScope,
    resource: { type: 'workflow' | 'workspace'; id: string },
    reason: string,
    counts: Counts,
    session: ClientSession,
  ) {
    return this.audit.record(session, {
      scope: 'workspace',
      orgId,
      actorUserId: 'protection',
      action: 'email.sending_held',
      resource,
      requestId: 'protection',
      details: { reason, ...counts },
    });
  }

  private async protectEveryone(now: Date, session: ClientSession) {
    const settings = await this.settings(session);
    if (settings.paused) {
      return;
    }
    const whole = await this.days.lately(platformOwner, now, settings.reviewed, session);
    const stopped = await this.stoppedSenders(session);
    // Days are counted whole, so of the day of a review only what is sure to come after it counts.
    const before = await this.days.latelyOf(stopped, now, settings.reviewed?.day, session);
    const workspaces =
      whole.complained > 0
        ? await this.days.complainedWorkspaces(now, settings.reviewed?.day, session)
        : 0;
    const reason = platformProblem(whole, before, workspaces);
    if (reason) {
      await this.pauseEveryone(reason, now, session);
    } else if (whole.complained > 1 || whole.bounced >= 5) {
      this.alert('platform_watch', whole.complained > 1 ? 'complaints' : 'bounces');
    }
  }

  /** Whose emails are stopped already, as owners of counts: each email under one of them. */
  private async stoppedSenders(session: ClientSession) {
    const held = await this.repository
      .workspaces(crossTenant('email_protection'))
      .find(
        { $or: [{ 'hold.at': { $exists: true } }, { sourceHeldAt: { $exists: true } }] },
        { session, limit: 1_000 },
      )
      .toArray();
    return held.flatMap(({ orgId, hold, sources }) =>
      hold
        ? [orgId]
        : Object.entries(sources ?? {}).flatMap(([id, source]) =>
            source.hold ? [sourceOwner(id)] : [],
          ),
    );
  }

  /** The emergency stop, pulled by itself. */
  async pauseEveryone(reason: string, now: Date, session?: ClientSession) {
    const { matchedCount } = await this.repository.settings.updateOne(
      { _id: settingsId, paused: { $exists: false } },
      { $set: { paused: { reason, at: now, by: 'protection' } } },
      session ? { session } : {},
    );
    if (matchedCount > 0) {
      this.alert('everyone_paused', reason);
    }
  }

  /** One line an alert can be set on. It names a workspace at most, never a person. */
  alert(kind: string, reason: string, workspaceId?: string) {
    this.logger.warn({
      event: 'email_alert',
      outcome: kind,
      reason,
      ...(workspaceId && { workspaceId }),
    });
  }
}
