import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { Database, duplicateKey } from '../../database/database.js';
import { systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { Events } from '../../platform/jobs/events.js';
import { GiveUp } from '../../platform/jobs/job-queue.js';
import { JobRunner } from '../../platform/jobs/job-runner.js';
import {
  type ContactResponse,
  ConversionRecords,
  ResponseRecords,
  submissionChanged,
} from '../submissions/index.js';
import { ContactRecords, responseEntryId, sourceOf } from './contact-records.js';
import { emailKeyOf } from './contact-text.js';
import { type Contact, ContactsRepository } from './contacts.repository.js';

export const contactSyncJob = 'contacts.sync';
/** Contacts wait this long after a first failure, doubling up to an hour, for about six hours. */
const retry = { backoffBaseMs: 10_000, backoffMaxMs: 60 * 60 * 1000 };
export const syncAttempts = 12;

/**
 * Keeps contacts in step with form responses, after the response is stored and apart from it: a
 * response is never delayed or lost because of its contact.
 *
 * Each run makes the contact match the response as it is now. It doesn't replay what happened,
 * so events that repeat, arrive late or arrive out of order all end the same way.
 */
@Injectable()
export class ContactSync implements OnModuleInit {
  constructor(
    private readonly repository: ContactsRepository,
    private readonly records: ContactRecords,
    private readonly responses: ResponseRecords,
    private readonly conversions: ConversionRecords,
    private readonly db: Database,
    private readonly events: Events,
    private readonly runner: JobRunner,
  ) {}

  onModuleInit() {
    this.events.subscribe(submissionChanged, { job: contactSyncJob, maxAttempts: syncAttempts });
    this.runner.register(
      contactSyncJob,
      async ({ orgId, payload }) => {
        const submissionId = payload['submissionId'];
        if (!orgId || typeof submissionId !== 'string') {
          throw new GiveUp('invalid_payload');
        }
        const outcome = await this.sync(systemScope(orgId, 'job'), submissionId);
        return outcome === 'missing' ? { cancelled: 'response_deleted' } : undefined;
      },
      retry,
    );
  }

  /** Makes one response's contact right. Safe to run at any time, any number of times. */
  async sync(scope: WorkspaceScope, submissionId: string): Promise<'done' | 'missing'> {
    const run = () => this.db.transaction((session) => this.apply(scope, submissionId, session));
    try {
      return await run();
    } catch (error) {
      // Two first responses from one address at once: the other made the contact, so use it.
      if (duplicateKey(error)) {
        return run();
      }
      throw error;
    }
  }

  private async apply(scope: WorkspaceScope, submissionId: string, session: ClientSession) {
    const response = await this.responses.lockForContact(scope, submissionId, session);
    if (!response) {
      return 'missing' as const;
    }
    const entryId = responseEntryId(submissionId);
    const entry = await this.repository.activity(scope).findOne({ _id: entryId }, { session });
    const counts =
      response.environment === 'production' &&
      response.status === 'accepted' &&
      !response.restrictedAt &&
      Boolean(response.email || entry?.linked);
    const emailKey = response.email && emailKeyOf(scope.orgId, response.email);
    // It stays with its contact while its address is what it was, even if a member has since
    // changed the contact's own address.
    const stays = entry && counts && (entry.emailKey === emailKey || !emailKey);
    if (entry && !stays) {
      await this.repository.activity(scope).deleteOne({ _id: entryId }, { session });
      await this.conversions.mark(scope, [submissionId], null, session);
      const previous = await this.records.lock(scope, { _id: entry.contactId }, session);
      if (previous) {
        await this.records.markResponses(scope, previous, session);
        await this.records.refresh(scope, previous, session);
      }
    }
    if (!counts) {
      return 'done' as const;
    }
    const contact = stays
      ? await this.records.lock(scope, { _id: entry.contactId }, session)
      : await this.contactFor(scope, response, session);
    if (!contact) {
      return 'done' as const;
    }
    if (!stays) {
      const first = sourceOf(response.attribution?.first, response.receivedAt);
      const converting = sourceOf(response.attribution?.converting, response.receivedAt);
      await this.records.note(
        scope,
        {
          _id: entryId,
          contactId: contact._id,
          type: 'response',
          at: response.receivedAt,
          submissionId,
          formId: response.formId,
          websiteId: response.websiteId,
          ...(emailKey && { emailKey }),
          ...(first && { first }),
          ...(converting && { converting }),
        },
        session,
      );
    }
    await this.records.markResponses(scope, contact, session);
    await this.records.refresh(scope, contact, session);
    return 'done' as const;
  }

  /** The one contact with this address: found, brought back from deleted, or made. */
  private async contactFor(
    scope: WorkspaceScope,
    response: ContactResponse,
    session: ClientSession,
  ): Promise<Contact | null> {
    const { email, receivedAt } = response;
    if (!email) {
      return null;
    }
    const contact = await this.records.lock(scope, { email }, session);
    if (!contact) {
      return this.records.insert(
        scope,
        {
          email,
          origin: 'form',
          createdFormId: response.formId,
          createdAt: receivedAt,
          acquisition: await this.records.acquisitionAt(scope, receivedAt, session),
        },
        session,
      );
    }
    // Someone deleted, who has written again since, is a contact again. An older response that is
    // only now being processed doesn't bring them back.
    if (contact.state === 'deleted' && contact.deletedAt && receivedAt > contact.deletedAt) {
      await this.records.note(
        scope,
        { contactId: contact._id, type: 'restored', at: receivedAt },
        session,
      );
      return this.records.update(
        scope,
        contact,
        { state: 'active', deletedAt: undefined, purgeAt: undefined },
        session,
      );
    }
    return contact;
  }
}
