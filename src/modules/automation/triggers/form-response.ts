import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { WorkflowTrigger } from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import { systemScope, type WorkspaceScope } from '../../../platform/access/scopes.js';
import { Events } from '../../../platform/jobs/events.js';
import { GiveUp } from '../../../platform/jobs/job-queue.js';
import { JobRunner } from '../../../platform/jobs/job-runner.js';
import { FormCatalog } from '../../form-catalog/index.js';
import { ResponseRecords, submissionChanged } from '../../submissions/index.js';
import { Definitions, type Issue, type TriggerDefinition } from '../definitions.js';
import { Engine, followJob } from '../engine.js';

type Settings = Extract<WorkflowTrigger, { type: 'form.response_accepted' }>;
const type = 'form.response_accepted' as const;

export const formTriggerKey = (formId: string) => `${type}:${formId}`;

/**
 * An accepted response to a form, whichever way it came in: the form's own page, an embed or the
 * API. It follows the same event as contacts, which says only that a response changed; the
 * response is read as it is now, so a late or repeated event changes nothing.
 */
@Injectable()
export class FormResponseTrigger implements TriggerDefinition<Settings>, OnModuleInit {
  readonly type = type;

  constructor(
    definitions: Definitions,
    private readonly forms: FormCatalog,
    private readonly responses: ResponseRecords,
    private readonly engine: Engine,
    private readonly events: Events,
    private readonly runner: JobRunner,
  ) {
    definitions.addTrigger<Settings>(this);
  }

  onModuleInit() {
    this.events.subscribe(submissionChanged, { job: followJob, maxAttempts: 10 });
    this.runner.register(
      followJob,
      async ({ orgId, payload }) => {
        const submissionId = payload['submissionId'];
        if (!orgId || typeof submissionId !== 'string') {
          throw new GiveUp('invalid_payload');
        }
        const outcome = await this.engine.follow(systemScope(orgId, 'job'), type, submissionId);
        return outcome === 'gone' ? { cancelled: 'response_deleted' } : undefined;
      },
      { backoffBaseMs: 5_000 },
    );
  }

  key({ formId }: Settings) {
    return formTriggerKey(formId);
  }

  async lockSource(scope: WorkspaceScope, { formId }: Settings, session: ClientSession) {
    return (await this.forms.lockForChange(scope, formId, session)) !== null;
  }

  async issues(
    scope: WorkspaceScope,
    { formId }: Settings,
    session?: ClientSession,
  ): Promise<Issue[]> {
    const form = await this.forms.find(scope, formId, session);
    if (!form) {
      return [{ code: 'form_deleted', blocking: true }];
    }
    return form.status === 'archived'
      ? [{ code: 'form_archived', blocking: true }]
      : form.status === 'closed'
        ? [{ code: 'form_closed', blocking: false }]
        : form.status === 'draft'
          ? [{ code: 'form_unpublished', blocking: false }]
          : [];
  }

  async lock(scope: WorkspaceScope, submissionId: string, session: ClientSession) {
    const response = await this.responses.lockForAutomation(scope, submissionId, session);
    if (!response) {
      return null;
    }
    const { source, formId, websiteId, receivedAt, email, environment } = response;
    const live =
      environment === 'production' && response.status === 'accepted' && !response.restrictedAt;
    return {
      id: submissionId,
      key: formTriggerKey(formId),
      // A record left from the earlier test mode never counts.
      state: live && source !== 'test' ? ('live' as const) : ('withdrawn' as const),
      occurredAt: receivedAt,
      facts: { formId, websiteId, source: source === 'test' ? ('hosted' as const) : source },
      ...(email && { email }),
      confirmationRequested: response.confirmationRequested === true,
    };
  }
}
