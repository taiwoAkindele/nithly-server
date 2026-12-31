import { Injectable } from '@nestjs/common';
import type { EmailContent, WorkflowAction, WorkflowTrigger } from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import { WorkspacesRepository } from '../../../core/workspaces.repository.js';
import type { WorkspaceScope } from '../../../platform/access/scopes.js';
import { ApiKeyRecords } from '../../api-keys/index.js';
import { FormCatalog } from '../../form-catalog/index.js';
import {
  CustomerEmail,
  hostnamesIn,
  misleading,
  oneLine,
  pageOn,
  ReplyAddresses,
  type SendRequest,
  senderName,
} from '../../messaging/index.js';
import { ResponseRecords } from '../../submissions/index.js';
import { WebsiteCatalog } from '../../websites/index.js';
import type { StoredRun } from '../automation.repository.js';
import {
  type ActionDefinition,
  type ActionResult,
  Definitions,
  type Execution,
  type Issue,
} from '../definitions.js';
import { asksForEmail } from '../form-email.js';

type Confirm = Extract<WorkflowAction, { type: 'email.confirmation' }>;

const minuteMs = 60_000;
const websitesRead = 1_000;

/** What a confirmation looks like, from what was written and the business's name. */
export const composeConfirmation = ({ message, link }: EmailContent) =>
  [message, ...(link ? ['', `${link.label}: ${link.url}`] : [])].join('\n');

/**
 * Confirms a response by email to the address given in it. One email goes to one person because
 * they sent one response: it isn't marketing, and never needs or changes that consent.
 */
@Injectable()
export class ConfirmByEmailAction implements ActionDefinition<Confirm> {
  readonly type = 'email.confirmation' as const;
  readonly job = 'automation.confirm_by_email';
  readonly maxAttempts = 8;
  /** Slow providers must not keep other work waiting, so it never fills every slot. */
  readonly policy = { backoffBaseMs: minuteMs, backoffMaxMs: 60 * minuteMs, share: 0.5 };
  readonly exclusive = true;

  constructor(
    definitions: Definitions,
    private readonly email: CustomerEmail,
    private readonly replies: ReplyAddresses,
    private readonly forms: FormCatalog,
    private readonly websites: WebsiteCatalog,
    private readonly responses: ResponseRecords,
    private readonly keys: ApiKeyRecords,
    private readonly workspaces: WorkspacesRepository,
  ) {
    definitions.addAction<Confirm>(this);
  }

  /** What is wrong with what it says. The same check serves its preview. */
  async contentIssues(
    scope: WorkspaceScope,
    { fromName, subject, message, link, replyToId }: EmailContent,
    session?: ClientSession,
  ): Promise<Issue[]> {
    const workspace = await this.workspaces
      .organizations(scope)
      .findOne({}, { ...(session && { session }), projection: { name: 1 } });
    const websites = await this.websites.withHostnames(scope, websitesRead, session);
    const own = new Set(websites.flatMap(({ hostnames }) => hostnames));
    const named = new Set([...own].map((hostname) => hostname.replace(/^www\./, '')));
    const elsewhere = [subject, message, link?.label ?? ''].some((text) =>
      hostnamesIn(text).some((hostname) => !named.has(hostname)),
    );
    const found = [
      ...(misleading(fromName, workspace?.name ?? '', named) ? ['sender_misleading'] : []),
      ...(subject === '' ? ['subject_missing'] : []),
      ...(message === '' ? ['message_missing'] : []),
      ...(elsewhere ? ['link_in_text'] : []),
      ...(link && link.label === '' ? ['link_label_missing'] : []),
      ...(link && !pageOn(link.url, own) ? ['link_not_yours'] : []),
      ...(replyToId && !(await this.replies.usable(scope, replyToId, session))
        ? ['reply_address_unavailable']
        : []),
    ];
    return found.map((code) => ({ code, blocking: true }));
  }

  async issues(
    scope: WorkspaceScope,
    action: Confirm,
    trigger: WorkflowTrigger,
    session?: ClientSession,
  ): Promise<Issue[]> {
    const { state } = await this.email.sending(scope, session);
    return [
      ...(await this.contentIssues(scope, action, session)),
      ...((await asksForEmail(this.forms, scope, trigger.formId, session))
        ? []
        : [{ code: 'no_email_question', blocking: true }]),
      // Whether emails go out now is no reason not to write, publish or turn this on.
      ...(state === 'ready' ? [] : [{ code: `email_${state}`, blocking: false }]),
    ];
  }

  async stops(
    scope: WorkspaceScope,
    workflowId: string,
    { formId }: WorkflowTrigger,
  ): Promise<Issue[]> {
    return (await this.email.sourceHeld(scope, { sourceId: workflowId, formId }))
      ? [{ code: 'email_workflow_held', blocking: false }]
      : [];
  }

  /** The business's name as it was when this was published: every attempt says the same. */
  async pin(
    scope: WorkspaceScope,
    _action: Confirm,
    _trigger: WorkflowTrigger,
    session: ClientSession,
  ) {
    const workspace = await this.workspaces
      .organizations(scope)
      .findOne({}, { session, projection: { name: 1 } });
    return { workspace: oneLine(workspace?.name ?? '') };
  }

  async perform({ scope, run, version, action, step }: Execution<Confirm>): Promise<ActionResult> {
    const request = {
      runId: run._id,
      actionId: action.id,
      sourceId: run.workflowId,
      responseId: run.subjectId,
      formId: run.formId ?? '',
      occurredAt: run.occurredAt,
      replyToId: action.replyToId,
    };
    if (!(await this.responses.wantsConfirmation(scope, run.subjectId))) {
      return step(() =>
        Promise.resolve({ kind: 'skipped', reason: 'confirmation_not_requested' } as const),
      ) as Promise<ActionResult>;
    }
    const apiKeyId = await this.responses.apiKeyOf(scope, run.subjectId);
    const busy = await this.email.room(scope, request, apiKeyId);
    if (busy) {
      return busy as ActionResult;
    }
    const allowed = await step<Parameters<CustomerEmail['send']>[1]>(async (session, subject) => {
      if (!subject.confirmationRequested) {
        return { kind: 'skipped', reason: 'confirmation_not_requested' };
      }
      if (!subject.email) {
        return { kind: 'skipped', reason: 'no_email' };
      }
      // A key someone else got hold of can send responses. Revoking it stops their emails too.
      if (apiKeyId && !(await this.keys.inUse(scope, apiKeyId, session))) {
        return this.interrupt(scope, run, action.id, 'api_key_revoked', session);
      }
      const full: SendRequest = { ...request, email: subject.email };
      return this.email.reserve(scope, full, session);
    });
    if (allowed.kind !== 'proceed') {
      return allowed;
    }
    const workspace = version.pins[action.id]?.['workspace'] ?? '';
    return this.email.send(scope, allowed.value, {
      subject: action.subject,
      text: composeConfirmation(action),
      // Missing on a version published before senders had names of their own.
      fromName: senderName((action.fromName as string | null | undefined) ?? workspace),
      workspace,
    });
  }

  interrupt(
    scope: WorkspaceScope,
    { _id }: Pick<StoredRun, '_id'>,
    actionId: string,
    reason: string,
    session: ClientSession,
  ): Promise<ActionResult> {
    return this.email.interrupt(scope, { runId: _id, actionId, reason }, session);
  }
}
