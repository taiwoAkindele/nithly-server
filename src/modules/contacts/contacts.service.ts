import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  type assignContact,
  type bulkContacts,
  type ContactActivityPage,
  type ContactCampaign,
  type ContactDetail,
  type ContactFilters,
  contactLimits,
  type ContactPage,
  type ContactProperty,
  contactPropertyKeys,
  contactPropertyList,
  type ContactSearch,
  type createContact,
  defaultReportingTimeZone,
  type setContactMarketing,
  type updateContact,
} from '@nithly/contracts';
import type { ClientSession, Document, Filter } from 'mongodb';
import type { z } from 'zod';
import { reportPeriod } from '../../common/calendar.js';
import { ApiException } from '../../common/http.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database, duplicateOn } from '../../database/database.js';
import { AccessService, allows } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import type { AuditAction } from '../../platform/audit/audit.repository.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { ContactRecovery, purgeAfter } from './contact-recovery.js';
import { Deletions } from '../../platform/erasure/deletions.js';
import { Erasure, personErased } from '../../platform/erasure/erasure.js';
import { CampaignCatalog } from '../campaign-catalog/index.js';
import { ConsentRecords, ResponseRecords } from '../submissions/index.js';
import { Suppressions } from '../suppressions/index.js';
import { ContactEngagement } from './contact-engagement.js';
import { ContactPresenter } from './contact-presenter.js';
import { ContactRecords, responseEntryId, sourceOf } from './contact-records.js';
import { identifiable, searchPrefixes } from './contact-text.js';
import {
  type Contact,
  type ContactActivityEntry,
  contactIndexes,
  ContactsRepository,
  type StoredValues,
} from './contacts.repository.js';

const dayMs = 86_400_000;
const activityPage = 30;
/** As for any request about a person: more than this needs support. */
const eraseLimit = 500;

export const contactMissing = () => new ApiException(404, 'not_found', 'Contact not found.');
export const contactRestricted = () =>
  new ApiException(
    409,
    'contact_restricted',
    'Processing is restricted for this contact. Lift the restriction to change it.',
  );
const contactDeleted = () =>
  new ApiException(409, 'conflict', 'This contact was deleted. Restore it to change it.');
const contactStale = () =>
  new ApiException(
    409,
    'stale_contact',
    'Someone else changed this contact since you opened it. Check their changes and try again.',
  );
const contactExists = (contact: Pick<Contact, '_id' | 'state'>) =>
  new ApiException(
    409,
    'contact_exists',
    contact.state === 'deleted'
      ? 'A contact with this email is in Recently deleted. Restore it instead.'
      : 'There’s already a contact with this email.',
    { email: 'There’s already a contact with this email.', contactId: contact._id },
  );
const nobody = () =>
  new ApiException(422, 'validation_failed', 'Enter a name, an email or a phone number.', {
    email: 'Enter a name, an email or a phone number.',
  });
const invalid = (field: string, message: string) =>
  new ApiException(422, 'validation_failed', message, { [field]: message });

const matching = (filters: ContactFilters, userId: string, now: Date): Filter<Contact> => {
  const since = (days: number) => new Date(now.getTime() - days * dayMs);
  const channel = (value: string) => (value === 'unknown' ? { $in: ['unknown', null] } : value);
  const activity = {
    ...(filters.activeWithinDays && { $gte: since(filters.activeWithinDays) }),
    ...(filters.inactiveForDays && { $lt: since(filters.inactiveForDays) }),
  };
  return {
    ...(filters.status?.length && { status: { $in: filters.status } }),
    ...(filters.owner && {
      ownerId:
        filters.owner === 'none'
          ? { $exists: false }
          : filters.owner === 'me'
            ? userId
            : filters.owner,
    }),
    ...(filters.tagIds?.length && { tagIds: { $all: filters.tagIds } }),
    ...(filters.websiteId && { websiteIds: filters.websiteId }),
    ...(filters.formId && { formIds: filters.formId }),
    ...(filters.origin && { origin: filters.origin }),
    ...(filters.originalChannel && { 'original.channel': channel(filters.originalChannel) }),
    ...(filters.latestChannel && { 'latest.channel': channel(filters.latestChannel) }),
    ...(filters.campaign && {
      $or: [{ 'original.campaign': filters.campaign }, { 'latest.campaign': filters.campaign }],
    }),
    ...(filters.marketing && { 'marketing.status': filters.marketing }),
    ...(filters.createdWithinDays && { createdAt: { $gte: since(filters.createdWithinDays) } }),
    ...(Object.keys(activity).length > 0 && { lastActivityAt: activity }),
  } as Filter<Contact>;
};

/** What a search finds. The text is matched at the start of words, through an index. */
export const contactFilter = (
  query: Pick<ContactSearch, 'q' | 'filters'> & { deleted?: boolean },
  userId: string,
  now = new Date(),
): Filter<Contact> => {
  const prefixes = searchPrefixes(query.q);
  return {
    state: query.deleted ? 'deleted' : 'active',
    ...(prefixes.length > 0 && {
      $and: prefixes.map((prefix) => ({
        searchTokens: { $regex: `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` },
      })),
    }),
    ...matching(query.filters, userId, now),
  };
};
export const contactOrder = ({ sort, direction }: Pick<ContactSearch, 'sort' | 'direction'>) => {
  const way = direction === 'asc' ? 1 : -1;
  return { [sort === 'name' ? 'sortName' : sort]: way, _id: way } as Record<string, 1 | -1>;
};

/**
 * The contacts a campaign is credited with, as part of a filter. Needs permission to see
 * campaigns as well, and finds exactly the people its own page counts.
 */
@Injectable()
export class CampaignContacts {
  constructor(
    private readonly campaigns: CampaignCatalog,
    private readonly engagement: ContactEngagement,
    private readonly workspacesRepository: WorkspacesRepository,
  ) {}

  async filter(scope: WorkspaceScope, campaign: ContactCampaign | undefined, now = new Date()) {
    if (!campaign) {
      return { filter: {}, more: false };
    }
    const names = await this.campaigns.namesFor(scope, campaign.id);
    const { model, contact, from, days } = campaign;
    const workspace = await this.workspacesRepository
      .organizations(scope)
      .findOne({ _id: scope.orgId }, { projection: { reportingTimeZone: 1 } });
    const period =
      from || days
        ? reportPeriod(campaign, workspace?.reportingTimeZone ?? defaultReportingTimeZone, now)
        : undefined;
    const ids = await this.engagement.contactIds(scope, {
      names,
      model,
      contact,
      first: period?.first,
      last: period?.last,
    });
    return {
      filter: { _id: { $in: ids.slice(0, contactLimits.total) } } satisfies Filter<Contact>,
      more: ids.length > contactLimits.total,
    };
  }
}

/** The indexes of migration 0007 that searches name. */
const searchIndex = { orgId: 1, state: 1, searchTokens: 1 };
const orderIndexes: Record<ContactSearch['sort'], Document> = {
  lastActivityAt: { orgId: 1, state: 1, lastActivityAt: -1, _id: -1 },
  createdAt: { orgId: 1, state: 1, createdAt: -1, _id: -1 },
  name: { orgId: 1, state: 1, sortName: 1, _id: 1 },
};
/** With more matches than this, a page of them is found soonest by walking the list in order. */
const commonMatches = 1_000;

/**
 * What members do with contacts. Each change locks the contact, applies the rules for restricted
 * and deleted contacts, and writes its timeline in the same transaction. Privileged changes are
 * also audited, with identifiers and counts only.
 */
@Injectable()
export class Contacts {
  constructor(
    private readonly repository: ContactsRepository,
    private readonly records: ContactRecords,
    private readonly presenter: ContactPresenter,
    private readonly responses: ResponseRecords,
    private readonly consents: ConsentRecords,
    private readonly suppressions: Suppressions,
    private readonly workspacesRepository: WorkspacesRepository,
    private readonly db: Database,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly erasure: Erasure,
    private readonly deletions: Deletions,
    private readonly recovery: ContactRecovery,
    private readonly campaignContacts: CampaignContacts,
  ) {}

  async search(orgId: string, userId: string, query: ContactSearch): Promise<ContactPage> {
    const scope = await this.access.require(orgId, userId, 'contacts.read');
    const skip = (query.page - 1) * query.pageSize;
    if (skip >= contactLimits.depth) {
      throw invalid('page', 'Search or filter to see more contacts.');
    }
    const campaign = await this.campaignContacts.filter(scope, query.campaign);
    const filter = { ...contactFilter(query, userId), ...campaign.filter };
    // People of one campaign are found by their identifiers, so no index needs naming.
    const searching = '$and' in filter && !query.campaign;
    const count = (hint?: Document) =>
      this.repository.contacts(scope).countDocuments(filter, {
        maxTimeMS: 10_000,
        limit: contactLimits.total + 1,
        ...(hint && { hint }),
      });
    const find = (hint?: Document) =>
      this.repository
        .contacts(scope)
        .find(filter, {
          maxTimeMS: 10_000,
          sort: contactOrder(query),
          skip,
          limit: query.pageSize,
          projection: { searchTokens: 0 },
          ...(hint && { hint }),
        })
        .toArray();
    let counted: number;
    let contacts: Contact[];
    if (searching) {
      // Named indexes: left to choose, MongoDB tries every one of them for each new search. How
      // many match decides the quicker way: walk the list in order, or gather the few and sort.
      counted = await count(searchIndex);
      contacts = await find(counted > commonMatches ? orderIndexes[query.sort] : searchIndex);
    } else {
      [counted, contacts] = await Promise.all([count(), find()]);
    }
    return {
      items: await this.presenter.rows(scope, contacts),
      total: Math.min(counted, contactLimits.total),
      more: campaign.more || counted > contactLimits.total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  private async view(scope: WorkspaceScope, contactId: string): Promise<ContactDetail> {
    const contact = await this.repository.contacts(scope).findOne({ _id: contactId });
    if (!contact) {
      throw contactMissing();
    }
    return this.presenter.detail(scope, contact);
  }

  async detail(orgId: string, userId: string, contactId: string) {
    return this.view(await this.access.require(orgId, userId, 'contacts.read'), contactId);
  }

  /** The contact a response belongs to, for the response's own page. */
  async forResponse(orgId: string, userId: string, submissionId: string) {
    const scope = await this.access.require(orgId, userId, 'contacts.read');
    const entry = await this.repository
      .activity(scope)
      .findOne({ _id: responseEntryId(submissionId) }, { projection: { contactId: 1 } });
    const contact =
      entry && (await this.repository.contacts(scope).findOne({ _id: entry.contactId }));
    if (!entry && !(await this.responses.existing(scope, [submissionId])).has(submissionId)) {
      throw new ApiException(404, 'not_found', 'Response not found.');
    }
    if (!contact) {
      return { contact: null };
    }
    const [row] = await this.presenter.rows(scope, [contact]);
    return { contact: row ? { id: row.id, name: row.name } : null };
  }

  async create(
    orgId: string,
    userId: string,
    input: z.infer<typeof createContact>,
  ): Promise<{ id: string }> {
    const { email, submissionId, operationId } = input;
    const now = new Date();
    try {
      const created = await this.db.transaction(async (session) => {
        const scope = await this.access.require(orgId, userId, 'contacts.create', {
          session,
          lock: true,
        });
        const prior = await this.repository
          .contacts(scope)
          .findOne({ operationId }, { session, projection: { createdBy: 1 } });
        if (prior) {
          return prior._id;
        }
        const values = this.entered({}, input.values, userId, now).values;
        const identity = { ...(email && { email }), values };
        if (!identifiable(identity)) {
          throw nobody();
        }
        if (email) {
          await this.requireFree(scope, email, session);
        }
        await this.requireTags(scope, input.tagIds, session);
        const contact = await this.records.insert(
          scope,
          {
            ...identity,
            origin: 'manual',
            acquisition: 'added',
            createdBy: userId,
            createdAt: now,
            workedAt: now,
            status: input.status,
            tagIds: [...new Set(input.tagIds)],
            operationId,
          },
          session,
        );
        await this.records.note(
          scope,
          { contactId: contact._id, type: 'created', at: now, userId },
          session,
        );
        if (submissionId) {
          await this.linkResponse(scope, contact, submissionId, userId, session);
          await this.records.markResponses(scope, contact, session);
        }
        await this.records.refresh(scope, contact, session);
        return contact._id;
      });
      return { id: created };
    } catch (error) {
      if (duplicateOn(error, contactIndexes.operation)) {
        return this.create(orgId, userId, input);
      }
      if (email && duplicateOn(error, contactIndexes.email)) {
        const scope = await this.access.require(orgId, userId, 'contacts.create');
        await this.requireFree(scope, email);
      }
      throw error;
    }
  }

  /** A response without an email belongs to nobody until a member says who sent it. */
  private async linkResponse(
    scope: WorkspaceScope,
    contact: Contact,
    submissionId: string,
    userId: string,
    session: ClientSession,
  ) {
    await this.access.require(scope.orgId, userId, 'submissions.read', { session });
    const response = await this.responses.lockForContact(scope, submissionId, session);
    if (
      !response ||
      response.environment !== 'production' ||
      response.status !== 'accepted' ||
      response.restrictedAt ||
      response.email
    ) {
      throw invalid('submissionId', 'A contact can’t be made from this response.');
    }
    const _id = responseEntryId(submissionId);
    if (await this.repository.activity(scope).findOne({ _id }, { session })) {
      throw new ApiException(409, 'conflict', 'This response already belongs to a contact.');
    }
    const first = sourceOf(response.attribution?.first, response.receivedAt);
    const converting = sourceOf(response.attribution?.converting, response.receivedAt);
    await this.records.note(
      scope,
      {
        _id,
        contactId: contact._id,
        type: 'response',
        at: response.receivedAt,
        submissionId,
        formId: response.formId,
        websiteId: response.websiteId,
        linked: true,
        ...(first && { first }),
        ...(converting && { converting }),
      },
      session,
    );
  }

  private async requireFree(
    scope: WorkspaceScope,
    email: string,
    session?: ClientSession,
    except?: string,
  ) {
    const existing = await this.repository
      .contacts(scope)
      .findOne({ email }, { projection: { state: 1 }, ...(session && { session }) });
    if (existing && existing._id !== except) {
      throw contactExists(existing);
    }
  }

  private async requireTags(scope: WorkspaceScope, tagIds: string[], session: ClientSession) {
    const wanted = [...new Set(tagIds)];
    if (wanted.length === 0) {
      return new Map<string, string>();
    }
    const tags = await this.repository
      .tags(scope)
      .find({ _id: { $in: wanted } }, { session })
      .toArray();
    if (tags.length !== wanted.length) {
      throw invalid('tagIds', 'One of these tags was deleted. Choose again.');
    }
    return new Map(tags.map(({ _id, name }) => [_id, name]));
  }

  /** Values a member typed, over what is there. An emptied value stays empty on purpose. */
  private entered(
    current: StoredValues,
    input: Partial<Record<ContactProperty, string | undefined>>,
    userId: string,
    at: Date,
  ) {
    const values: StoredValues = { ...current };
    const changed: ContactProperty[] = [];
    for (const key of contactPropertyKeys) {
      const value = input[key];
      if (value === undefined || value === (current[key]?.value ?? '')) {
        continue;
      }
      values[key] = { value, by: 'member', at, userId };
      changed.push(key);
    }
    return { values, changed };
  }

  /** The contact, locked, if a member may change it now. */
  private async lockActive(scope: WorkspaceScope, contactId: string, session: ClientSession) {
    const contact = await this.records.lock(scope, { _id: contactId }, session);
    if (!contact) {
      throw contactMissing();
    }
    if (contact.state === 'deleted') {
      throw contactDeleted();
    }
    if (contact.restrictedAt) {
      throw contactRestricted();
    }
    return contact;
  }

  async update(
    orgId: string,
    userId: string,
    contactId: string,
    input: z.infer<typeof updateContact>,
  ) {
    const now = new Date();
    const { email } = input;
    const scope = await this.db
      .transaction(async (session) => {
        const scope = await this.access.require(orgId, userId, 'contacts.edit', {
          session,
          lock: true,
        });
        let contact = await this.lockActive(scope, contactId, session);
        const by = { contactId, at: now, userId };
        if (email !== undefined || input.values) {
          if (contact.revision !== input.revision) {
            throw contactStale();
          }
          const { values, changed } = this.entered(contact.values, input.values ?? {}, userId, now);
          const before = contact.email;
          const newEmail = email === undefined ? before : (email ?? undefined);
          const emailChanged = newEmail !== before;
          if (emailChanged || changed.length > 0) {
            if (!identifiable({ ...(newEmail && { email: newEmail }), values })) {
              throw nobody();
            }
            if (emailChanged && newEmail) {
              await this.requireFree(scope, newEmail, session, contactId);
              // The same person at a new address: someone who unsubscribed stays unsubscribed.
              const optOut = before && (await this.suppressions.find(scope, before, session));
              if (optOut) {
                await this.suppressions.add(scope, newEmail, optOut, session);
              }
            }
            contact = await this.records.update(
              scope,
              contact,
              {
                values,
                email: newEmail,
                revision: contact.revision + 1,
                ...this.records.worked(contact, now),
              },
              session,
            );
            await this.records.note(
              scope,
              { ...by, type: 'edited', changes: [...(emailChanged ? ['email'] : []), ...changed] },
              session,
            );
            // Suggestions a member just answered go, and marketing follows the address.
            contact = (await this.records.refresh(scope, contact, session)) ?? contact;
          }
        }
        if (input.status && input.status !== contact.status) {
          contact = await this.setStatus(scope, contact, input.status, by, session);
        }
        if (input.tagIds) {
          await this.setTags(scope, contact, [...new Set(input.tagIds)], by, session);
        }
        return scope;
      })
      .catch(async (error: unknown) => {
        if (email && duplicateOn(error, contactIndexes.email)) {
          const scope = await this.access.require(orgId, userId, 'contacts.edit');
          await this.requireFree(scope, email, undefined, contactId);
        }
        throw error;
      });
    return this.view(scope, contactId);
  }

  private async setStatus(
    scope: WorkspaceScope,
    contact: Contact,
    status: Contact['status'],
    by: Pick<ContactActivityEntry, 'contactId' | 'at' | 'userId'>,
    session: ClientSession,
  ) {
    await this.records.note(scope, { ...by, type: 'status_changed', changes: [status] }, session);
    return this.records.update(
      scope,
      contact,
      { status, ...this.records.worked(contact, by.at) },
      session,
    );
  }

  private async setTags(
    scope: WorkspaceScope,
    contact: Contact,
    tagIds: string[],
    by: Pick<ContactActivityEntry, 'contactId' | 'at' | 'userId'>,
    session: ClientSession,
  ) {
    if (tagIds.length > contactLimits.tags) {
      throw invalid('tagIds', `A contact can have ${contactLimits.tags} tags.`);
    }
    const added = tagIds.filter((id) => !contact.tagIds.includes(id));
    const removed = contact.tagIds.filter((id) => !tagIds.includes(id));
    if (added.length === 0 && removed.length === 0) {
      return contact;
    }
    const names = await this.requireTags(scope, added, session);
    const gone = await this.repository
      .tags(scope)
      .find({ _id: { $in: removed } }, { session })
      .toArray();
    await this.records.note(
      scope,
      {
        ...by,
        type: 'tags_changed',
        changes: [
          ...[...names.values()].map((name) => `+${name}`),
          ...gone.map(({ name }) => `-${name}`),
        ],
      },
      session,
    );
    return this.records.update(
      scope,
      contact,
      { tagIds, ...this.records.worked(contact, by.at) },
      session,
    );
  }

  /** An owner must be a member who may see contacts. */
  private async requireOwner(scope: WorkspaceScope, ownerId: string, session: ClientSession) {
    const membership = await this.workspacesRepository
      .memberships(scope)
      .findOne({ userId: ownerId }, { session });
    if (!membership || !allows(membership, 'contacts.read')) {
      throw invalid('ownerId', 'Choose someone who can see contacts.');
    }
  }

  private async setOwner(
    scope: WorkspaceScope,
    contact: Contact,
    ownerId: string | null,
    by: Pick<ContactActivityEntry, 'contactId' | 'at' | 'userId'>,
    session: ClientSession,
  ) {
    if ((contact.ownerId ?? null) === ownerId) {
      return false;
    }
    await this.records.note(
      scope,
      { ...by, type: 'assigned', ...(ownerId && { assigneeId: ownerId }) },
      session,
    );
    await this.records.update(
      scope,
      contact,
      { ownerId: ownerId ?? undefined, ...this.records.worked(contact, by.at) },
      session,
    );
    return true;
  }

  async assign(
    orgId: string,
    userId: string,
    contactId: string,
    { ownerId }: z.infer<typeof assignContact>,
  ) {
    const at = new Date();
    const scope = await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'contacts.assign', {
        session,
        lock: true,
      });
      if (ownerId) {
        await this.requireOwner(scope, ownerId, session);
      }
      const contact = await this.lockActive(scope, contactId, session);
      await this.setOwner(scope, contact, ownerId, { contactId, at, userId }, session);
      return scope;
    });
    return this.view(scope, contactId);
  }

  /** Takes the newer answer a response gave, or keeps what is there and stops asking. */
  async resolveSuggestion(
    orgId: string,
    userId: string,
    contactId: string,
    property: ContactProperty,
    use: boolean,
  ) {
    const at = new Date();
    const scope = await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'contacts.edit', {
        session,
        lock: true,
      });
      const contact = await this.lockActive(scope, contactId, session);
      const suggestion = contact.suggestions[property];
      if (!suggestion) {
        throw new ApiException(409, 'stale_contact', 'This suggestion was already answered.');
      }
      const suggestions = { ...contact.suggestions };
      delete suggestions[property];
      await this.records.update(
        scope,
        contact,
        {
          suggestions,
          ...(use
            ? {
                // Chosen by a member, so later responses suggest again rather than replace it.
                values: {
                  ...contact.values,
                  [property]: { value: suggestion.value, by: 'member' as const, at, userId },
                },
                revision: contact.revision + 1,
              }
            : {
                dismissed: { ...contact.dismissed, [property]: suggestion.submissionId ?? '' },
              }),
          ...this.records.worked(contact, at),
        },
        session,
      );
      if (use) {
        await this.records.note(
          scope,
          { contactId, at, userId, type: 'edited', changes: [property] },
          session,
        );
      }
      return scope;
    });
    return this.view(scope, contactId);
  }

  /**
   * What the person told the business about marketing. Subscribing someone needs a note of how
   * the business knows, which is kept as the evidence; it is the only thing that lifts an
   * earlier opt-out.
   */
  async setMarketing(
    orgId: string,
    userId: string,
    contactId: string,
    input: z.infer<typeof setContactMarketing>,
    requestId: string,
  ) {
    const at = new Date();
    if (input.status === 'subscribed' && !input.note) {
      throw invalid('note', 'Say how this person agreed.');
    }
    const scope = await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'contacts.edit', {
        session,
        lock: true,
      });
      const contact = await this.lockActive(scope, contactId, session);
      const { email } = contact;
      if (!email) {
        throw invalid('status', 'Add an email first: marketing preferences belong to an address.');
      }
      if (contact.marketing.status === input.status && !contact.marketing.reviewNeeded) {
        return scope;
      }
      if (input.status === 'subscribed') {
        await this.suppressions.lift(scope, email, session);
        await this.consents.record(
          scope,
          { email, contactId, source: 'member', note: input.note, userId, at },
          session,
        );
      } else {
        await this.consents.withdraw(scope, email, { at, channel: 'dashboard', userId }, session);
        await this.suppressions.add(scope, email, { at, source: 'dashboard' }, session);
      }
      await this.records.note(
        scope,
        { contactId, at, userId, type: 'marketing_changed', changes: [input.status] },
        session,
      );
      await this.records.update(
        scope,
        contact,
        {
          marketing: await this.records.marketing(scope, contact, session),
          ...this.records.worked(contact, at),
        },
        session,
      );
      await this.record(session, orgId, userId, 'contact.marketing_changed', contactId, requestId, {
        status: input.status,
      });
      return scope;
    });
    return this.view(scope, contactId);
  }

  private record(
    session: ClientSession,
    orgId: string,
    actorUserId: string,
    action: AuditAction,
    contactId: string | null,
    requestId: string,
    details?: Record<string, string | number | boolean>,
  ) {
    return this.audit.record(session, {
      scope: 'workspace',
      orgId,
      actorUserId,
      action,
      resource: contactId ? { type: 'contact', id: contactId } : { type: 'workspace', id: orgId },
      requestId,
      ...(details && { details }),
    });
  }

  /** Processing limited at the person's request, or allowed again and brought up to date. */
  async restrict(
    orgId: string,
    userId: string,
    contactId: string,
    restricted: boolean,
    requestId: string,
  ) {
    const at = new Date();
    const scope = await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'contacts.edit', {
        session,
        lock: true,
      });
      const contact = await this.records.lock(scope, { _id: contactId }, session);
      if (!contact) {
        throw contactMissing();
      }
      if (contact.state === 'deleted') {
        throw contactDeleted();
      }
      if ((contact.restrictedAt !== undefined) === restricted) {
        return scope;
      }
      const changed = await this.records.update(
        scope,
        contact,
        {
          restrictedAt: restricted ? at : undefined,
          ...this.records.worked(contact, at),
        },
        session,
      );
      await this.records.note(
        scope,
        { contactId, at, userId, type: restricted ? 'restricted' : 'unrestricted' },
        session,
      );
      if (!restricted) {
        await this.records.refresh(scope, changed, session);
      }
      await this.record(
        session,
        orgId,
        userId,
        restricted ? 'contact.restricted' : 'contact.unrestricted',
        contactId,
        requestId,
      );
      return scope;
    });
    return this.view(scope, contactId);
  }

  private async setDeleted(
    scope: WorkspaceScope,
    contact: Contact,
    deleted: boolean,
    by: Pick<ContactActivityEntry, 'contactId' | 'at' | 'userId'>,
    session: ClientSession,
  ) {
    if ((contact.state === 'deleted') === deleted) {
      return false;
    }
    if (contact.restrictedAt) {
      return null;
    }
    await this.records.note(scope, { ...by, type: deleted ? 'deleted' : 'restored' }, session);
    await this.records.update(
      scope,
      contact,
      deleted
        ? {
            state: 'deleted',
            deletedAt: by.at,
            purgeAt: purgeAfter(by.at),
          }
        : {
            state: 'active',
            deletedAt: undefined,
            purgeAt: undefined,
            // Restoring is work on it, so a retention limit starts again from here.
            ...this.records.worked(contact, by.at),
          },
      session,
    );
    return true;
  }

  /** Moves a contact to Recently deleted, or brings it back. Its responses aren't touched. */
  async delete(
    orgId: string,
    userId: string,
    contactId: string,
    deleted: boolean,
    requestId: string,
  ) {
    const at = new Date();
    await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'contacts.delete', {
        session,
        lock: true,
      });
      const contact = await this.records.lock(scope, { _id: contactId }, session);
      if (!contact) {
        throw contactMissing();
      }
      const changed = await this.setDeleted(
        scope,
        contact,
        deleted,
        { contactId, at, userId },
        session,
      );
      if (changed === null) {
        throw contactRestricted();
      }
      if (changed) {
        await this.record(
          session,
          orgId,
          userId,
          deleted ? 'contact.deleted' : 'contact.restored',
          contactId,
          requestId,
          // The ledger has the contact itself, so a recovery doesn't go by this event.
          ...(deleted ? [{ kept: true }] : []),
        );
        if (deleted) {
          await this.recovery.announceDeleted(orgId, [contactId], at);
        }
      }
    });
    return { ok: true as const };
  }

  /** One change to up to 100 contacts, all or none. Restricted ones are left out. */
  async bulk(
    orgId: string,
    userId: string,
    input: z.infer<typeof bulkContacts>,
    requestId: string,
  ) {
    const at = new Date();
    const permission = (
      {
        tag: 'contacts.edit',
        untag: 'contacts.edit',
        status: 'contacts.edit',
        assign: 'contacts.assign',
        delete: 'contacts.delete',
        restore: 'contacts.delete',
      } as const
    )[input.action];
    const ids = [...new Set(input.ids)].sort();
    return this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, permission, { session, lock: true });
      if (input.action === 'assign' && input.ownerId) {
        await this.requireOwner(scope, input.ownerId, session);
      }
      if (input.action === 'tag') {
        await this.requireTags(scope, input.tagIds, session);
      }
      const changedIds: string[] = [];
      for (const contactId of ids) {
        const contact = await this.records.lock(scope, { _id: contactId }, session);
        const usable =
          contact &&
          !contact.restrictedAt &&
          (input.action === 'restore' || contact.state === 'active');
        if (!usable) {
          continue;
        }
        const by = { contactId, at, userId };
        if (await this.applyBulk(scope, contact, input, by, session)) {
          changedIds.push(contactId);
        }
      }
      const changed = changedIds.length;
      if (changed > 0 && (input.action === 'delete' || input.action === 'restore')) {
        await this.record(
          session,
          orgId,
          userId,
          input.action === 'delete' ? 'contact.deleted' : 'contact.restored',
          null,
          requestId,
          { contacts: changed, ...(input.action === 'delete' && { kept: true }) },
        );
      }
      if (input.action === 'delete') {
        await this.recovery.announceDeleted(orgId, changedIds, at);
      }
      return { changed, skipped: ids.length - changed };
    });
  }

  private async applyBulk(
    scope: WorkspaceScope,
    contact: Contact,
    input: z.infer<typeof bulkContacts>,
    by: Pick<ContactActivityEntry, 'contactId' | 'at' | 'userId'>,
    session: ClientSession,
  ): Promise<boolean> {
    switch (input.action) {
      case 'tag':
      case 'untag': {
        const next =
          input.action === 'tag'
            ? [...new Set([...contact.tagIds, ...input.tagIds])]
            : contact.tagIds.filter((id) => !input.tagIds.includes(id));
        // One contact that is full doesn't stop the others.
        if (next.length > contactLimits.tags) {
          return false;
        }
        return (await this.setTags(scope, contact, next, by, session)) !== contact;
      }
      case 'status':
        if (contact.status === input.status) {
          return false;
        }
        await this.setStatus(scope, contact, input.status, by, session);
        return true;
      case 'assign':
        return this.setOwner(scope, contact, input.ownerId, by, session);
      case 'delete':
      case 'restore':
        return (
          (await this.setDeleted(scope, contact, input.action === 'delete', by, session)) === true
        );
    }
  }

  /**
   * Erases a person for good, from their contact: the contact, its notes and timeline, their
   * responses and consent records. Only a digest saying they unsubscribed can remain.
   */
  async erase(
    orgId: string,
    userId: string,
    contactId: string,
    confirm: string,
    requestId: string,
  ) {
    const { responses } = await this.deletions.request(async (session) => {
      const scope = await this.access.require(orgId, userId, 'submissions.delete', {
        session,
        lock: true,
      });
      const contact = await this.records.lock(scope, { _id: contactId }, session);
      if (!contact) {
        throw contactMissing();
      }
      const expected = contact.email ?? 'ERASE';
      if (confirm !== expected) {
        const message = contact.email
          ? 'Type the email address to confirm.'
          : 'Type ERASE to confirm.';
        throw invalid('confirm', message);
      }
      const submissionIds = [
        ...new Set([
          ...(await this.records.responseIds(scope, contactId, session)),
          ...(contact.email
            ? await this.responses.idsOf(scope, contact.email, eraseLimit + 1, session)
            : []),
        ]),
      ];
      if (submissionIds.length > eraseLimit) {
        throw new ApiException(
          422,
          'too_many_records',
          `This person has more than ${eraseLimit} responses. Contact Nithly support to erase them.`,
        );
      }
      const { email } = contact;
      return {
        scope,
        about: `person:${contactId}`,
        reason: personErased,
        targets: {
          responses: submissionIds,
          ...(await this.erasure.personRecords(session, scope, { email, contactId })),
        },
        audit: {
          actorUserId: userId,
          action: 'contact.erased',
          resource: { type: 'contact', id: contactId },
          requestId,
          details: { responses: submissionIds.length },
        },
      };
    });
    return { responses: responses.length };
  }

  async activity(
    orgId: string,
    userId: string,
    contactId: string,
    cursor: string | undefined,
  ): Promise<ContactActivityPage> {
    const scope = await this.access.require(orgId, userId, 'contacts.read');
    if (
      !(await this.repository
        .contacts(scope)
        .findOne({ _id: contactId }, { projection: { _id: 1 } }))
    ) {
      throw contactMissing();
    }
    const after = cursor === undefined ? null : readCursor(cursor);
    const entries = await this.repository
      .activity(scope)
      .find(
        {
          contactId,
          ...(after && {
            $or: [{ at: { $lt: after.at } }, { at: after.at, _id: { $lt: after.id } }],
          }),
        },
        { sort: { at: -1, _id: -1 }, limit: activityPage + 1 },
      )
      .toArray();
    const shown = entries.slice(0, activityPage);
    const last = shown.at(-1);
    const notes = await this.repository
      .notes(scope)
      .find({ _id: { $in: shown.flatMap(({ noteId }) => (noteId ? [noteId] : [])) } })
      .toArray();
    return {
      items: await this.presenter.activity(scope, shown, notes),
      next: entries.length > activityPage && last ? writeCursor(last) : null,
    };
  }

  /** Writes a note, and its line in the timeline. */
  async addNote(orgId: string, userId: string, contactId: string, text: string) {
    const at = new Date();
    return this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'contacts.edit', {
        session,
        lock: true,
      });
      const contact = await this.lockActive(scope, contactId, session);
      const _id = randomUUID();
      await this.repository
        .notes(scope)
        .insertOne({ _id, orgId, contactId, text, userId, createdAt: at }, { session });
      await this.records.note(scope, { contactId, type: 'note', at, userId, noteId: _id }, session);
      await this.records.update(scope, contact, this.records.worked(contact, at), session);
      return { id: _id };
    });
  }

  /** People change their own notes only. Those who may delete contacts can remove any note. */
  async changeNote(
    orgId: string,
    userId: string,
    contactId: string,
    noteId: string,
    text: string | null,
  ) {
    await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'contacts.edit', {
        session,
        lock: true,
      });
      await this.lockActive(scope, contactId, session);
      const note = await this.repository
        .notes(scope)
        .findOne({ _id: noteId, contactId }, { session });
      if (!note) {
        throw new ApiException(404, 'not_found', 'Note not found.');
      }
      const mine = note.userId === userId;
      if (!mine && (text !== null || !allows(scope.membership, 'contacts.delete'))) {
        throw new ApiException(403, 'forbidden', 'You can only change notes you wrote.');
      }
      if (text === null) {
        await this.repository.notes(scope).deleteOne({ _id: noteId }, { session });
        await this.repository.activity(scope).deleteOne({ contactId, noteId }, { session });
      } else {
        await this.repository
          .notes(scope)
          .updateOne({ _id: noteId }, { $set: { text, editedAt: new Date() } }, { session });
      }
    });
    return { ok: true as const };
  }
}

const writeCursor = ({ at, _id }: ContactActivityEntry) =>
  Buffer.from(`${at.getTime()}|${_id}`).toString('base64url');
const readCursor = (cursor: string) => {
  const [, at, id] = /^(\d{1,15})\|(.+)$/.exec(Buffer.from(cursor, 'base64url').toString()) ?? [];
  if (!at || !id) {
    throw invalid('cursor', 'Open the contact again to see more.');
  }
  return { at: new Date(Number(at)), id };
};

/** The label of a property, for files. */
export const propertyLabel = (key: ContactProperty) =>
  contactPropertyList.find((item) => item.key === key)?.label ?? key;
