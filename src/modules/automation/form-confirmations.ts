import { Injectable } from '@nestjs/common';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { CustomerEmail } from '../messaging/index.js';
import { AutomationRepository } from './automation.repository.js';
import { formTriggerKey } from './triggers/form-response.js';

/**
 * Whether a form's page offers a confirmation by email. It is offered only while one would really
 * be sent: a workflow for this form is on, and this workspace's emails are going out. What
 * someone asked for is kept with their response, and is what lets the email go.
 */
@Injectable()
export class FormConfirmations {
  constructor(
    private readonly repository: AutomationRepository,
    private readonly email: CustomerEmail,
  ) {}

  async offered(scope: WorkspaceScope, formId: string) {
    const workflow = await this.repository
      .workflows(scope)
      .findOne(
        { exclusiveKeys: `email.confirmation:${formTriggerKey(formId)}` },
        { projection: { _id: 1 } },
      );
    if (!workflow) {
      return false;
    }
    return (
      (await this.email.sending(scope)).state === 'ready' &&
      !(await this.email.sourceHeld(scope, { sourceId: workflow._id, formId }))
    );
  }
}
