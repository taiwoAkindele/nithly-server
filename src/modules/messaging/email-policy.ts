import { Inject, Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { type Config, CONFIG } from '../../config/config.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Logger } from '../../platform/logging/logger.js';
import { EmailDays } from './email-days.js';
import { platformProblem, workspaceProblem } from './email-protection.js';
import { dayMs, platformOwner } from './email-time.js';
import {
  type EmailSettings,
  type EmailWorkspace,
  MessagingRepository,
  type SendingState,
} from './messaging.repository.js';

export const settingsId = 'customer' as const;
const newForMs = 7 * dayMs;

export type Limits = { workspaceDaily: number; daily: number; monthly: number };
export type Policy = { settings: EmailSettings; workspace: EmailWorkspace | null };

/** Whether businesses may email the people who respond to them, and how much. */
@Injectable()
export class EmailPolicy {
  constructor(
    private readonly repository: MessagingRepository,
    private readonly days: EmailDays,
    private readonly audit: AuditService,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** This server is set up to send such email. */
  get configured() {
    const { transport, sender } = this.config.customerEmail;
    return Boolean(transport && sender);
  }

  async settings(session?: ClientSession): Promise<EmailSettings> {
    return (
      (await this.repository.settings.findOne({ _id: settingsId }, session ? { session } : {})) ?? {
        _id: settingsId,
        access: 'selected',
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
    const allowed =
      settings.access === 'everyone' ? workspace?.allowed !== false : workspace?.allowed === true;
    if (!allowed) {
      return { state: 'not_enabled', reason: null };
    }
    if (workspace?.hold) {
      return { state: 'held', reason: workspace.hold.reason };
    }
    return settings.paused
      ? { state: 'paused', reason: settings.paused.reason }
      : { state: 'ready', reason: null };
  }

  limits({ settings, workspace }: Policy, now: Date): Limits {
    const { limits } = this.config.customerEmail;
    const usual = settings.workspaceDailyLimit ?? limits.workspaceDaily;
    const recent =
      !workspace?.firstSentAt || now.getTime() - workspace.firstSentAt.getTime() < newForMs;
    return {
      workspaceDaily:
        workspace?.dailyLimit ?? (recent ? Math.min(usual, limits.newWorkspaceDaily) : usual),
      daily: settings.dailyLimit ?? limits.daily,
      monthly: settings.monthlyLimit ?? limits.monthly,
    };
  }

  /**
   * Stops a workspace, or everyone, when what came back about their emails is bad enough. Runs in
   * the transaction that counted it. Only support lifts either.
   */
  async protect(scope: WorkspaceScope | null, now: Date, session: ClientSession) {
    const settings = await this.settings(session);
    if (scope) {
      const workspace = await this.repository.workspaces(scope).findOne({}, { session });
      const counts = await this.days.lately(scope.orgId, now, workspace?.reviewed, session);
      const reason = workspaceProblem(counts);
      if (workspace && !workspace.hold && reason) {
        await this.repository
          .workspaces(scope)
          .updateOne({}, { $set: { hold: { reason, at: now, by: 'protection' } } }, { session });
        await this.audit.record(session, {
          scope: 'workspace',
          orgId: scope.orgId,
          actorUserId: 'protection',
          action: 'email.sending_held',
          resource: { type: 'workspace', id: scope.orgId },
          requestId: 'protection',
          details: { reason, ...counts },
        });
        this.alert('workspace_held', reason, scope.orgId);
      } else if (counts.complained > 0 || reason) {
        this.alert('workspace_watch', reason ?? 'complaints', scope.orgId);
      }
    }
    if (settings.paused) {
      return;
    }
    const counts = await this.days.lately(platformOwner, now, settings.reviewed, session);
    const reason = platformProblem(
      counts,
      counts.complained > 0
        ? await this.days.complainedWorkspaces(now, settings.reviewed?.day, session)
        : 0,
    );
    if (reason) {
      const { _id, access, ...rest } = settings;
      await this.repository.settings.updateOne(
        { _id },
        {
          $set: { ...rest, paused: { reason, at: now, by: 'protection' } },
          $setOnInsert: { access },
        },
        { session, upsert: true },
      );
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
