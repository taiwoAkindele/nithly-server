import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { EmailContent, EmailPreview, EmailSending, ReplyAddress } from '@nithly/contracts';
import { ApiException } from '../../common/http.js';
import { rateLimit } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import type { User } from '../../core/users.repository.js';
import { Database } from '../../database/database.js';
import { AccessService } from '../../platform/access/access.service.js';
import { systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Events } from '../../platform/jobs/events.js';
import { GiveUp } from '../../platform/jobs/job-queue.js';
import { JobRunner } from '../../platform/jobs/job-runner.js';
import {
  CustomerEmail,
  emailConfirmed,
  oneLine,
  ReplyAddresses,
  senderName,
} from '../messaging/index.js';
import { ConfirmByEmailAction, composeConfirmation } from './actions/confirm-by-email.js';
import { Engine } from './engine.js';
import { type Change, Workflows } from './workflows.service.js';

const confirmedJob = 'automation.email_confirmed';
const hourMs = 3_600_000;

/** The email side of workflows for the people who write them. */
@Injectable()
export class WorkflowEmail implements OnModuleInit {
  constructor(
    private readonly access: AccessService,
    private readonly email: CustomerEmail,
    private readonly replies: ReplyAddresses,
    private readonly confirm: ConfirmByEmailAction,
    private readonly workflows: Workflows,
    private readonly workspaces: WorkspacesRepository,
    private readonly limits: RateLimitsRepository,
    private readonly audit: AuditService,
    private readonly engine: Engine,
    private readonly events: Events,
    private readonly runner: JobRunner,
    private readonly db: Database,
  ) {}

  onModuleInit() {
    // The provider said after all that it had an email we had given up on.
    this.events.subscribe(emailConfirmed, { job: confirmedJob, maxAttempts: 10 });
    this.runner.register(confirmedJob, async ({ orgId, payload: { runId, actionId } }) => {
      if (!orgId || typeof runId !== 'string' || typeof actionId !== 'string') {
        throw new GiveUp('invalid_payload');
      }
      await this.engine.settle(systemScope(orgId, 'job'), runId, actionId, { kind: 'done' });
    });
  }

  async sending(orgId: string, userId: string): Promise<EmailSending> {
    return this.email.sending(await this.access.require(orgId, userId, 'automation.read'));
  }

  private async workspaceName(scope: WorkspaceScope) {
    const workspace = await this.workspaces
      .organizations(scope)
      .findOne({}, { projection: { name: 1 } });
    return oneLine(workspace?.name ?? '');
  }

  private async compose(scope: WorkspaceScope, content: EmailContent, to: string) {
    const workspace = await this.workspaceName(scope);
    const replyTo = content.replyToId ? await this.replies.usable(scope, content.replyToId) : null;
    return this.email.compose(scope, {
      to,
      replyTo,
      content: {
        subject: content.subject,
        text: composeConfirmation(content),
        fromName: senderName(content.fromName ?? workspace),
        workspace,
      },
    });
  }

  /** What would be sent, put together by the code that sends it. Unfinished text is fine. */
  async preview(orgId: string, user: User, content: EmailContent): Promise<EmailPreview> {
    const scope = await this.access.require(orgId, user._id, 'automation.read');
    const { from, replyTo, subject, text } = await this.compose(scope, content, user.email);
    return { from, replyTo, subject, text };
  }

  /** Sends what is being written to whoever is writing it: their own verified address only. */
  async test(change: Change, user: User, content: EmailContent): Promise<{ sentTo: string }> {
    const scope = await this.access.require(change.orgId, user._id, 'automation.manage');
    if (!user.emailVerifiedAt) {
      throw new ApiException(
        409,
        'email_unavailable',
        'Verify your account’s email address first. Tests go only to it.',
      );
    }
    if ((await this.confirm.contentIssues(scope, content)).length > 0) {
      throw new ApiException(
        422,
        'workflow_incomplete',
        'Finish the email before you send a test. Fix what it lists, then try again.',
      );
    }
    const tests = await this.email.testLimits();
    await rateLimit(this.limits, 'email-test:person', user._id, tests.person, hourMs);
    await rateLimit(this.limits, 'email-test:workspace', scope.orgId, tests.workspace, 24 * hourMs);
    const mail = await this.compose(scope, content, user.email);
    const outcome = await this.email.sendTest(scope, user.email, mail);
    if (outcome !== 'sent') {
      throw new ApiException(
        outcome === 'unavailable' ? 409 : 503,
        'email_unavailable',
        outcome === 'unavailable'
          ? 'This workspace can’t send email right now, so the test wasn’t sent.'
          : 'The email service didn’t accept the test. Try again in a few minutes.',
      );
    }
    await this.db.transaction((session) =>
      this.audit.record(session, {
        scope: 'workspace',
        orgId: scope.orgId,
        actorUserId: user._id,
        action: 'email.test_sent',
        resource: { type: 'workspace', id: scope.orgId },
        requestId: change.requestId,
      }),
    );
    return { sentTo: user.email };
  }

  async replyAddresses(orgId: string, userId: string): Promise<ReplyAddress[]> {
    const scope = await this.access.require(orgId, userId, 'automation.read');
    const used = await this.workflows.replyAddressesInUse(scope);
    return this.replies.list(scope, (id) => used.has(id));
  }

  /** Adding one decides where customers' answers go, as publishing decides what they are sent. */
  addReplyAddress({ orgId, userId, requestId }: Change, email: string) {
    return this.replies.add(
      (session) =>
        this.access.require(orgId, userId, 'automation.publish', { session, lock: true }),
      { userId, requestId },
      email,
    );
  }

  async removeReplyAddress({ orgId, userId, requestId }: Change, id: string) {
    await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'automation.publish', {
        session,
        lock: true,
      });
      if ((await this.workflows.replyAddressesInUse(scope, session)).has(id)) {
        throw new ApiException(
          409,
          'reply_address_in_use',
          'A workflow that is on sends replies to this address. Choose another address there first.',
        );
      }
      await this.replies.remove(scope, { userId, requestId }, id, session);
    });
  }
}
