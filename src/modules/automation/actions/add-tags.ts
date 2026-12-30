import { Injectable } from '@nestjs/common';
import type { WorkflowAction, WorkflowTrigger } from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import type { WorkspaceScope } from '../../../platform/access/scopes.js';
import { ContactTagging } from '../../contacts/index.js';
import { FormCatalog } from '../../form-catalog/index.js';
import {
  type ActionDefinition,
  type ActionResult,
  Definitions,
  type Execution,
  type Issue,
} from '../definitions.js';
import { asksForEmail } from '../form-email.js';

type AddTags = Extract<WorkflowAction, { type: 'contact.add_tags' }>;

const minuteMs = 60_000;
/** How long it waits for the response's contact, which is made by its own job. */
const givesUpAfterMs = 7 * 24 * 60 * minuteMs;
/** Often at first, when the contact is on its way; hourly once something must be holding it up. */
const nextLook = (waitedMs: number) =>
  waitedMs < minuteMs
    ? 10_000
    : waitedMs < 10 * minuteMs
      ? minuteMs
      : waitedMs < 60 * minuteMs
        ? 5 * minuteMs
        : 60 * minuteMs;

/** Adds tags to the contact a response came from. It never makes one: that is contacts' work. */
@Injectable()
export class AddTagsAction implements ActionDefinition<AddTags> {
  readonly type = 'contact.add_tags' as const;
  readonly job = 'automation.add_tags';
  readonly maxAttempts = 8;
  readonly permission = 'contacts.edit' as const;

  constructor(
    definitions: Definitions,
    private readonly tagging: ContactTagging,
    private readonly forms: FormCatalog,
  ) {
    definitions.addAction<AddTags>(this);
  }

  async issues(
    scope: WorkspaceScope,
    { tagIds }: AddTags,
    trigger: WorkflowTrigger,
    session?: ClientSession,
  ): Promise<Issue[]> {
    const existing = await this.tagging.existing(scope, tagIds, session);
    return [
      ...(tagIds.length === 0
        ? [{ code: 'tags_missing', blocking: true }]
        : existing.size === 0
          ? [{ code: 'tags_deleted', blocking: true }]
          : existing.size < new Set(tagIds).size
            ? [{ code: 'tag_deleted', blocking: false }]
            : []),
      ...((await asksForEmail(this.forms, scope, trigger.formId, session))
        ? []
        : [{ code: 'no_email_question', blocking: true }]),
    ];
  }

  async perform({ scope, run, action, step }: Execution<AddTags>): Promise<ActionResult> {
    const result = await step<never>(async (session, { id, email }) => {
      const tagged = await this.tagging.addFromResponse(
        scope,
        { submissionId: id, tagIds: action.tagIds },
        session,
      );
      if (tagged.outcome === 'tagged') {
        return { kind: 'done', ...(tagged.missing > 0 && { reason: 'tag_deleted' }) };
      }
      if (tagged.outcome === 'refused') {
        return { kind: 'skipped', reason: tagged.reason };
      }
      if (!email) {
        return { kind: 'skipped', reason: 'no_email' };
      }
      const waited = Date.now() - run.createdAt.getTime();
      return waited > givesUpAfterMs
        ? { kind: 'failed', reason: 'contact_not_created' }
        : { kind: 'wait', reason: 'contact_pending', delayMs: nextLook(waited) };
    });
    return result as ActionResult;
  }
}
