import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  contactLimits,
  type ContactProperty,
  contactPropertyKeys,
  effectiveMapping,
  isPhone,
} from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { Continuity } from '../../platform/safety/continuity.js';
import type { Touch } from '../analytics/index.js';
import { FormCatalog, type FormVersion } from '../form-catalog/index.js';
import {
  type ConsentRecord,
  ConsentRecords,
  type ContactMark,
  type ContactResponse,
  ConversionRecords,
  ResponseRecords,
} from '../submissions/index.js';
import { Suppressions } from '../suppressions/index.js';
import { ContactEngagement } from './contact-engagement.js';
import { derived, emailKeyOf, sameValue, tidy } from './contact-text.js';
import {
  type Contact,
  type ContactActivityEntry,
  ContactsRepository,
  type StoredMarketing,
  type StoredSource,
  type StoredValue,
  type StoredValues,
} from './contacts.repository.js';

/** Responses read when a contact is worked out again. Older ones stay counted and listed. */
const recentResponses = 50;
/** How long after a restore an integration may still be sending what it had sent before. */
const resentMs = 7 * 86_400_000;
/** Forms and websites remembered for filters. */
const placesKept = 100;

export const responseEntryId = (submissionId: string) => `response:${submissionId}`;

export const sourceOf = (touch: Touch | null | undefined, at: Date): StoredSource | undefined =>
  touch
    ? {
        at,
        channel: touch.channel,
        source: touch.utm?.source ?? null,
        medium: touch.utm?.medium ?? null,
        campaign: touch.utm?.campaign ?? null,
        referrerHost: touch.referrerHost ?? null,
      }
    : undefined;

/** The values one response gives, by the mapping its published version had. */
export const valuesIn = (
  response: Pick<ContactResponse, '_id' | 'formId' | 'answers' | 'receivedAt'>,
  version: Pick<FormVersion, 'definition' | 'contactMapping'> | undefined,
): StoredValues => {
  if (!version) {
    return {};
  }
  const mapping = effectiveMapping(version.definition, version.contactMapping);
  const values: StoredValues = {};
  for (const [fieldId, property] of Object.entries(mapping)) {
    const answer = response.answers[fieldId];
    const value = typeof answer === 'string' ? tidy(answer) : '';
    if (value && (property !== 'phone' || isPhone(value))) {
      values[property] = {
        value,
        by: 'response',
        at: response.receivedAt,
        submissionId: response._id,
        formId: response.formId,
      };
    }
  }
  return values;
};

/**
 * What a value should be, given the newest answer for it. What a member or an import entered
 * stands: a newer answer that differs becomes a suggestion. A value from a response follows the
 * responses, newest first, and one whose response was deleted stays until a newer one replaces it.
 */
export const settle = (
  property: ContactProperty,
  current: StoredValue | undefined,
  newest: StoredValue | undefined,
  { stands, dismissed }: { stands: boolean; dismissed: string | undefined },
): { value?: StoredValue; suggestion?: StoredValue } => {
  if (current && current.by !== 'response') {
    const suggested =
      newest &&
      newest.at > current.at &&
      newest.submissionId !== dismissed &&
      !sameValue(property, newest.value, current.value);
    return { value: current, ...(suggested && { suggestion: newest }) };
  }
  if (current && stands && (!newest || newest.at <= current.at)) {
    return { value: current };
  }
  return newest ? { value: newest } : {};
};

/** Whether a person may be sent marketing, from their opt-out and the evidence held. */
export const marketingOf = (
  records: readonly ConsentRecord[],
  suppression: { at: Date; source: 'form' | 'dashboard' | 'request' | 'import' } | null,
): StoredMarketing => {
  const given = records.find(({ status }) => status === 'given');
  if (suppression) {
    return {
      status: 'unsubscribed',
      at: suppression.at,
      by:
        suppression.source === 'form' || suppression.source === 'import'
          ? suppression.source
          : 'member',
      ...(given && given.createdAt > suppression.at && { reviewNeeded: true as const }),
    };
  }
  if (given) {
    const evidence = given.wording ?? given.note;
    return {
      status: 'subscribed',
      at: given.createdAt,
      by: given.source ?? 'form',
      ...(evidence && { evidence }),
      ...(given.formId && { formId: given.formId }),
    };
  }
  const withdrawn = records.find(({ status }) => status === 'withdrawn');
  return withdrawn
    ? { status: 'unsubscribed', at: withdrawn.updatedAt, by: 'member' }
    : { status: 'not_set' };
};

/** Splits a change into what is set and what is removed. */
const setOrUnset = (changes: Partial<Record<keyof Contact, unknown>>) => {
  const entries = Object.entries(changes);
  const removed = entries.filter(([, value]) => value === undefined);
  return {
    $set: Object.fromEntries(entries.filter(([, value]) => value !== undefined)),
    ...(removed.length > 0 && {
      $unset: Object.fromEntries(removed.map(([key]) => [key, true as const])),
    }),
  };
};

/**
 * What every way of changing a contact shares, always inside the caller's transaction: locking
 * it, writing its timeline, working out what its responses say, and removing it for good.
 */
@Injectable()
export class ContactRecords {
  constructor(
    private readonly repository: ContactsRepository,
    private readonly responses: ResponseRecords,
    private readonly consents: ConsentRecords,
    private readonly conversions: ConversionRecords,
    private readonly suppressions: Suppressions,
    private readonly forms: FormCatalog,
    private readonly engagement: ContactEngagement,
    private readonly continuity: Continuity,
  ) {}

  /** The contact, written first so that two changes to it at once run one after the other. */
  lock(
    scope: WorkspaceScope,
    filter: { _id: string } | { email: string },
    session: ClientSession,
  ): Promise<Contact | null> {
    return this.repository
      .contacts(scope)
      .findOneAndUpdate(
        filter,
        { $inc: { lockSequence: 1 } },
        { session, returnDocument: 'after' },
      );
  }

  async insert(
    scope: WorkspaceScope,
    details: Pick<Contact, 'origin' | 'createdAt'> & Partial<Contact>,
    session: ClientSession,
  ): Promise<Contact> {
    const base = {
      values: {},
      suggestions: {},
      status: 'new' as const,
      tagIds: [],
      formIds: [],
      websiteIds: [],
      submissionCount: 0,
      marketing: { status: 'not_set' as const },
      lastActivityAt: details.createdAt,
      revision: 0,
      lockSequence: 0,
      state: 'active' as const,
      ...details,
      _id: randomUUID(),
      orgId: scope.orgId,
    };
    const contact: Contact = { ...base, ...derived(base) };
    await this.repository.contacts(scope).insertOne(contact, { session });
    return contact;
  }

  /** Applies a change and returns the contact with it. `undefined` removes a field. */
  async update(
    scope: WorkspaceScope,
    contact: Contact,
    changes: { [Key in keyof Contact]?: Contact[Key] | undefined },
    session: ClientSession,
  ): Promise<Contact> {
    const next = { ...contact, ...changes } as Contact;
    await this.repository.contacts(scope).updateOne(
      { _id: contact._id },
      setOrUnset({
        ...changes,
        ...('state' in changes && { stateAt: new Date() }),
        ...(('values' in changes || 'email' in changes) && derived(next)),
      }),
      { session },
    );
    return next;
  }

  /** A member's (or an import's) work on a contact counts as activity. */
  worked(contact: Contact, at: Date) {
    return {
      workedAt: at,
      lastActivityAt: at > contact.lastActivityAt ? at : contact.lastActivityAt,
    };
  }

  async note(
    scope: WorkspaceScope,
    entry: Omit<ContactActivityEntry, '_id' | 'orgId'> & { _id?: string },
    session: ClientSession,
  ) {
    await this.repository
      .activity(scope)
      .insertOne({ _id: randomUUID(), ...entry, orgId: scope.orgId }, { session });
  }

  /**
   * The evidence for an address that may be relied on. Consent from before a restore may have been
   * withdrawn since: it stays on record, and doesn't count. Nor does what a server sends with an
   * API key shortly after one: it may be sending again what the backup forgot.
   */
  async evidence(scope: WorkspaceScope, email: string, session: ClientSession) {
    const from = await this.continuity.consentsFrom(session);
    const records = await this.consents.forPerson(scope, email, session);
    const until = from && new Date(from.getTime() + resentMs);
    return records.filter(
      ({ status, createdAt, history }) =>
        status !== 'given' ||
        !from ||
        !until ||
        createdAt >= until ||
        (createdAt >= from && !history.some(({ channel }) => channel === 'api')),
    );
  }

  /** The opt-out and consent held about an address, tied to its contact. */
  async marketing(
    scope: WorkspaceScope,
    contact: Pick<Contact, '_id' | 'email'>,
    session: ClientSession,
  ): Promise<StoredMarketing> {
    const { email } = contact;
    if (!email) {
      return { status: 'not_set' };
    }
    await this.consents.link(scope, email, contact._id, session);
    // One after the other: a transaction runs one operation at a time.
    const records = await this.evidence(scope, email, session);
    return marketingOf(records, await this.suppressions.find(scope, email, session));
  }

  /**
   * Works out again everything a contact takes from its responses and consent: values,
   * suggestions, sources, places, count, marketing and last activity. It reads what is true now,
   * so running it twice, late or out of order gives the same contact. A contact that only ever
   * came from responses, and has none left, goes with them. A restricted one is left as it is.
   */
  async refresh(scope: WorkspaceScope, contact: Contact, session: ClientSession) {
    if (contact.restrictedAt) {
      return contact;
    }
    const activity = this.repository.activity(scope);
    const mine = { contactId: contact._id, type: 'response' as const };
    const submissionCount = await activity.countDocuments(mine, { session });
    if (submissionCount === 0 && contact.origin === 'form' && !contact.workedAt) {
      await this.remove(scope, contact, session);
      return null;
    }
    const newest = await activity
      .find(mine, { session, sort: { at: -1, _id: -1 }, limit: recentResponses })
      .toArray();
    const [oldest] = await activity
      .find(mine, { session, sort: { at: 1, _id: 1 }, limit: 1 })
      .toArray();
    const responses = (
      await this.responses.forContact(
        scope,
        newest.flatMap(({ submissionId, responseDeletedAt }) =>
          submissionId && !responseDeletedAt ? [submissionId] : [],
        ),
        session,
      )
    ).sort((one, other) => other.receivedAt.getTime() - one.receivedAt.getTime());
    const versions = new Map(
      (
        await this.forms.versions(
          scope,
          responses.flatMap(({ versionId }) => (versionId ? [versionId] : [])),
          session,
        )
      ).map((version) => [version._id, version]),
    );
    const given = responses.map((response) =>
      valuesIn(response, response.versionId ? versions.get(response.versionId) : undefined),
    );
    const read = new Set(responses.map(({ _id }) => _id));
    // Values from responses that weren't read again: they stand while still linked here.
    const elsewhere = contactPropertyKeys.flatMap((key) => {
      const from = contact.values[key]?.submissionId;
      return from && !read.has(from) ? [responseEntryId(from)] : [];
    });
    const linked = new Set(
      elsewhere.length === 0
        ? []
        : (
            await activity
              .find(
                { _id: { $in: elsewhere }, contactId: contact._id },
                { session, projection: { submissionId: 1 } },
              )
              .toArray()
          ).map(({ submissionId }) => submissionId),
    );
    const values: StoredValues = {};
    const suggestions: StoredValues = {};
    for (const key of contactPropertyKeys) {
      const current = contact.values[key];
      const settled = settle(key, current, given.find((item) => item[key])?.[key], {
        stands: linked.has(current?.submissionId),
        dismissed: contact.dismissed?.[key],
      });
      if (settled.value) {
        values[key] = settled.value;
      }
      if (settled.suggestion) {
        suggestions[key] = settled.suggestion;
      }
    }
    const places = async (field: 'formId' | 'websiteId') =>
      (await activity.distinct(field, mine, { session }))
        .filter((value): value is string => typeof value === 'string')
        .slice(0, placesKept);
    const formIds = await places('formId');
    const websiteIds = await places('websiteId');
    const last = newest[0]?.at;
    const lastActivityAt = [contact.createdAt, contact.workedAt, last]
      .filter((at) => at !== undefined)
      .reduce((one, other) => (one > other ? one : other));
    return this.update(
      scope,
      contact,
      {
        values,
        suggestions,
        // Made by responses, it began with the earliest, whichever was processed first.
        ...(contact.origin === 'form' &&
          oldest && { createdAt: oldest.at, createdFormId: oldest.formId }),
        original: oldest?.first,
        latest: newest[0]?.converting,
        formIds,
        websiteIds,
        submissionCount,
        lastActivityAt,
        marketing: await this.marketing(scope, contact, session),
      },
      session,
    );
  }

  /**
   * Says of each of a contact's responses whether it brought the contact or came from someone
   * already known, on its line here and on its conversion. The earliest one counts as what the
   * contact itself is; every other is `existing`. It reads what is true now, so two first
   * responses at once, repeats and late arrivals all end with one new contact. Callers hold the
   * contact's lock.
   */
  async markResponses(scope: WorkspaceScope, contact: Contact, session: ClientSession) {
    const activity = this.repository.activity(scope);
    const mine = { contactId: contact._id, type: 'response' as const };
    const [oldest] = await activity
      .find(mine, { session, sort: { at: 1, _id: 1 }, limit: 1 })
      .toArray();
    if (!oldest) {
      return;
    }
    const set = async (entries: ContactActivityEntry[], mark: ContactMark) => {
      if (entries.length === 0) {
        return;
      }
      await activity.updateMany(
        { _id: { $in: entries.map(({ _id }) => _id) } },
        { $set: { acquisition: mark } },
        { session },
      );
      await this.conversions.mark(
        scope,
        entries.flatMap(({ submissionId }) => (submissionId ? [submissionId] : [])),
        mark,
        session,
      );
    };
    const others = await activity
      .find(
        { ...mine, _id: { $ne: oldest._id }, acquisition: { $ne: 'existing' } },
        { session, projection: { submissionId: 1 } },
      )
      .toArray();
    await set(others, 'existing');
    const first =
      contact.origin === 'form'
        ? contact.acquisition
        : // Added by hand from a response, or a response still on its way when it was added.
          oldest.at < contact.createdAt
          ? 'new'
          : 'existing';
    if (first && first !== 'added' && first !== oldest.acquisition) {
      await set([oldest], first);
    }
  }

  /**
   * What a contact made by a response at this time counts as. While a workspace's earlier
   * responses haven't been gone through, one whose response is gone may have been theirs.
   */
  async acquisitionAt(
    scope: WorkspaceScope,
    at: Date,
    session: ClientSession,
  ): Promise<'new' | 'unknown'> {
    if (await this.engagement.ready(scope.orgId)) {
      return 'new';
    }
    const lost = await this.earliestLost(scope, at, session);
    return lost ? 'unknown' : 'new';
  }

  /** When the earliest response was that is gone, and belonged to nobody known. */
  async earliestLost(scope: WorkspaceScope, before: Date, session?: ClientSession) {
    for await (const rows of this.conversions.withoutResponse(scope, before, session)) {
      const known = await this.entriesOf(scope, rows, session);
      const lost = rows.find(({ submissionId }) => !known.has(submissionId));
      if (lost) {
        return lost.occurredAt;
      }
    }
    return null;
  }

  /** Which of these responses are in somebody's timeline. */
  async entriesOf(
    scope: WorkspaceScope,
    rows: { submissionId: string }[],
    session?: ClientSession,
  ) {
    const entries = await this.repository
      .activity(scope)
      .find(
        { _id: { $in: rows.map(({ submissionId }) => responseEntryId(submissionId)) } },
        { projection: { submissionId: 1 }, ...(session && { session }) },
      )
      .toArray();
    return new Set(entries.map(({ submissionId }) => submissionId));
  }

  /**
   * Leaves nothing linking a person's conversions to them, including those whose response was
   * deleted before they asked: only their timeline still knew of those. Responses that came
   * after they asked keep theirs.
   */
  async anonymiseConversions(
    scope: WorkspaceScope,
    contactId: string,
    newer: readonly string[],
    session: ClientSession,
  ) {
    const entries = await this.repository
      .activity(scope)
      .find({ contactId, type: 'response' }, { session, projection: { submissionId: 1 } })
      .toArray();
    await this.conversions.anonymise(
      scope,
      entries.flatMap(({ submissionId }) =>
        submissionId && !newer.includes(submissionId) ? [submissionId] : [],
      ),
      session,
    );
  }

  /** Removes a contact and everything kept about it. Opt-outs stay; responses aren't touched. */
  async remove(
    scope: WorkspaceScope,
    contact: Pick<Contact, '_id' | 'email'>,
    session: ClientSession,
  ) {
    const about = { contactId: contact._id };
    await this.repository.contacts(scope).deleteOne({ _id: contact._id }, { session });
    await this.repository.notes(scope).deleteMany(about, { session });
    await this.repository.activity(scope).deleteMany(about, { session });
    await this.consents.release(scope, contact._id, session);
  }

  /** Someone's rows in any import that is waiting or running. */
  async stagedIds(scope: WorkspaceScope, email: string, session: ClientSession) {
    const rows = await this.repository
      .importRows(scope)
      .find({ emailKeys: emailKeyOf(scope.orgId, email) }, { session, projection: { _id: 1 } })
      .toArray();
    return rows.map(({ _id }) => _id);
  }

  /** The responses in a contact's timeline that still exist. */
  async responseIds(scope: WorkspaceScope, contactId: string, session?: ClientSession) {
    const entries = await this.repository
      .activity(scope)
      .find(
        { contactId, type: 'response', responseDeletedAt: { $exists: false } },
        {
          projection: { submissionId: 1 },
          limit: contactLimits.total,
          ...(session && { session }),
        },
      )
      .toArray();
    return entries.flatMap(({ submissionId }) => (submissionId ? [submissionId] : []));
  }
}
