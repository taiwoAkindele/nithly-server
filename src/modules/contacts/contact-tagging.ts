import { Injectable } from '@nestjs/common';
import { contactLimits } from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { ContactRecords, responseEntryId } from './contact-records.js';
import { ContactsRepository } from './contacts.repository.js';

export type TaggingOutcome =
  /** `missing`: tags that no longer exist. The rest are on the contact. */
  | { outcome: 'tagged'; missing: number }
  /** The response isn't in anybody's timeline: not yet, or it has no address. */
  | { outcome: 'no_contact' }
  | {
      outcome: 'refused';
      reason: 'tags_deleted' | 'contact_deleted' | 'contact_restricted' | 'contact_tags_full';
    };

/** Tags put on contacts by Nithly on a workspace's behalf, rather than by a member. */
@Injectable()
export class ContactTagging {
  constructor(
    private readonly repository: ContactsRepository,
    private readonly records: ContactRecords,
  ) {}

  /**
   * Tags whoever sent a response, inside the caller's transaction. It isn't a member's work on
   * the contact, so it doesn't count as activity and never extends how long the contact is kept.
   */
  async addFromResponse(
    scope: WorkspaceScope,
    { submissionId, tagIds }: { submissionId: string; tagIds: readonly string[] },
    session: ClientSession,
  ): Promise<TaggingOutcome> {
    const entry = await this.repository
      .activity(scope)
      .findOne(
        { _id: responseEntryId(submissionId) },
        { session, projection: { contactId: 1, _id: 1 } },
      );
    if (!entry) {
      return { outcome: 'no_contact' };
    }
    const contact = await this.records.lock(scope, { _id: entry.contactId }, session);
    if (!contact) {
      return { outcome: 'no_contact' };
    }
    if (contact.state === 'deleted') {
      return { outcome: 'refused', reason: 'contact_deleted' };
    }
    if (contact.restrictedAt) {
      return { outcome: 'refused', reason: 'contact_restricted' };
    }
    const wanted = [...new Set(tagIds)];
    const tags = await this.repository
      .tags(scope)
      .find({ _id: { $in: wanted } }, { session })
      .toArray();
    if (tags.length === 0) {
      return { outcome: 'refused', reason: 'tags_deleted' };
    }
    const added = tags.filter(({ _id }) => !contact.tagIds.includes(_id));
    if (contact.tagIds.length + added.length > contactLimits.tags) {
      return { outcome: 'refused', reason: 'contact_tags_full' };
    }
    if (added.length > 0) {
      await this.records.note(
        scope,
        {
          contactId: contact._id,
          type: 'tags_changed',
          at: new Date(),
          changes: added.map(({ name }) => `+${name}`),
        },
        session,
      );
      await this.records.update(
        scope,
        contact,
        { tagIds: [...contact.tagIds, ...added.map(({ _id }) => _id)] },
        session,
      );
    }
    return { outcome: 'tagged', missing: wanted.length - tags.length };
  }

  /** Every tag, by name, to choose from. */
  async all(scope: WorkspaceScope) {
    const tags = await this.repository
      .tags(scope)
      .find({}, { sort: { key: 1 }, limit: contactLimits.workspaceTags })
      .toArray();
    return tags.map(({ _id, name }) => ({ id: _id, name }));
  }

  /** Which of these tags still exist. */
  async existing(scope: WorkspaceScope, tagIds: readonly string[], session?: ClientSession) {
    const found = await this.repository
      .tags(scope)
      .find(
        { _id: { $in: [...new Set(tagIds)] } },
        { projection: { _id: 1 }, ...(session && { session }) },
      )
      .toArray();
    return new Set(found.map(({ _id }) => _id));
  }

  /** The responses of a contact, newest first, for looking up what was done about them. */
  async responsesOf(scope: WorkspaceScope, contactId: string, limit: number) {
    const entries = await this.repository
      .activity(scope)
      .find(
        { contactId, type: 'response', responseDeletedAt: { $exists: false } },
        { projection: { submissionId: 1 }, sort: { at: -1, _id: -1 }, limit },
      )
      .toArray();
    return entries.flatMap(({ submissionId }) => (submissionId ? [submissionId] : []));
  }
}
