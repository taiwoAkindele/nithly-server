import { Injectable } from '@nestjs/common';
import {
  type ContactActivity,
  type ContactDetail,
  type ContactProperty,
  contactPropertyKeys,
  type ContactRow,
  type ContactSource,
} from '@nithly/contracts';
import { UsersRepository } from '../../core/users.repository.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { allows } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { FormCatalog } from '../form-catalog/index.js';
import { displayName } from './contact-text.js';
import {
  type Contact,
  type ContactActivityEntry,
  type ContactNote,
  ContactsRepository,
  type StoredSource,
  type StoredValue,
} from './contacts.repository.js';

type Person = { id: string; name: string | null; email: string };
const removedForm = 'A deleted form';

const sourceView = (source: StoredSource | undefined): ContactSource | null =>
  source ? { ...source, at: source.at.toISOString() } : null;

/** Contacts as the dashboard shows them, with the names behind their identifiers. */
@Injectable()
export class ContactPresenter {
  constructor(
    private readonly repository: ContactsRepository,
    private readonly usersRepository: UsersRepository,
    private readonly workspacesRepository: WorkspacesRepository,
    private readonly forms: FormCatalog,
  ) {}

  private async people(userIds: Iterable<string | undefined>) {
    const ids = [...new Set(userIds)].filter((id) => id !== undefined);
    const users =
      ids.length === 0
        ? []
        : await this.usersRepository.users
            .find({ _id: { $in: ids } }, { projection: { email: 1, firstName: 1, lastName: 1 } })
            .toArray();
    const found = new Map(
      users.map(({ _id, email, firstName, lastName }): [string, Person] => [
        _id,
        { id: _id, name: [firstName, lastName].filter(Boolean).join(' ').trim() || null, email },
      ]),
    );
    return (userId: string | undefined) => (userId && found.get(userId)) || null;
  }

  private async formNames(scope: WorkspaceScope, formIds: Iterable<string | undefined>) {
    const ids = [...new Set(formIds)].filter((id) => id !== undefined);
    const names = new Map(
      ids.length === 0
        ? []
        : (await this.forms.labels(scope, ids)).map(({ _id, name }) => [_id, name]),
    );
    return (formId: string | undefined) =>
      formId ? { id: formId, name: names.get(formId) ?? removedForm } : null;
  }

  private async tagNames(scope: WorkspaceScope, tagIds: Iterable<string>) {
    const ids = [...new Set(tagIds)];
    const tags =
      ids.length === 0
        ? []
        : await this.repository
            .tags(scope)
            .find({ _id: { $in: ids } }, { projection: { name: 1 } })
            .toArray();
    const names = new Map(tags.map(({ _id, name }) => [_id, name]));
    // A tag deleted a moment ago can still be on contacts; it isn't shown.
    return (list: string[]) =>
      list.flatMap((id) => {
        const name = names.get(id);
        return name === undefined ? [] : [{ id, name }];
      });
  }

  async rows(scope: WorkspaceScope, contacts: Contact[]): Promise<ContactRow[]> {
    const [person, tags] = await Promise.all([
      this.people(contacts.map(({ ownerId }) => ownerId)),
      this.tagNames(
        scope,
        contacts.flatMap(({ tagIds }) => tagIds),
      ),
    ]);
    return contacts.map((contact) => {
      const value = (key: ContactProperty) => contact.values[key]?.value || null;
      return {
        id: contact._id,
        name: displayName(contact),
        email: contact.email ?? null,
        phone: value('phone'),
        company: value('company'),
        jobTitle: value('jobTitle'),
        status: contact.status,
        owner: person(contact.ownerId),
        tags: tags(contact.tagIds),
        origin: contact.origin,
        originalSource: sourceView(contact.original),
        latestSource: sourceView(contact.latest),
        marketing: contact.marketing.status,
        submissionCount: contact.submissionCount,
        createdAt: contact.createdAt.toISOString(),
        lastActivityAt: contact.lastActivityAt.toISOString(),
        restricted: contact.restrictedAt !== undefined,
        purgeAt: contact.purgeAt?.toISOString() ?? null,
      };
    });
  }

  async detail(scope: WorkspaceScope, contact: Contact): Promise<ContactDetail> {
    const stored = [contact.values, contact.suggestions].flatMap((values) => Object.values(values));
    const seesResponses = allows(scope.membership, 'submissions.read');
    const submissionIds = stored.flatMap(({ submissionId }) =>
      submissionId ? [submissionId] : [],
    );
    const [rows, person, form, gone] = await Promise.all([
      this.rows(scope, [contact]),
      this.people([contact.createdBy, ...stored.map(({ userId }) => userId)]),
      this.formNames(scope, [
        contact.createdFormId,
        contact.marketing.formId,
        ...stored.map(({ formId }) => formId),
      ]),
      submissionIds.length === 0
        ? []
        : this.repository
            .activity(scope)
            .find(
              {
                contactId: contact._id,
                submissionId: { $in: submissionIds },
                responseDeletedAt: { $exists: true },
              },
              { projection: { submissionId: 1 } },
            )
            .toArray(),
    ]);
    const deletedResponses = new Set(gone.map(({ submissionId }) => submissionId));
    const view = (item: StoredValue) => {
      const responseDeleted = deletedResponses.has(item.submissionId);
      return {
        value: item.value,
        provenance: {
          by: item.by,
          at: item.at.toISOString(),
          form: form(item.formId),
          submissionId: seesResponses && !responseDeleted ? (item.submissionId ?? null) : null,
          responseDeleted,
          person: person(item.userId),
        },
      };
    };
    const views = (values: Contact['values']) =>
      Object.fromEntries(
        contactPropertyKeys.flatMap((key) => {
          const item = values[key];
          return item?.value ? [[key, view(item)]] : [];
        }),
      );
    const [row] = rows;
    if (!row) {
      throw new Error('A contact always has a row.');
    }
    const { marketing } = contact;
    return {
      ...row,
      revision: contact.revision,
      values: views(contact.values),
      suggestions: views(contact.suggestions),
      createdBy: person(contact.createdBy),
      createdForm: form(contact.createdFormId),
      marketing: {
        status: marketing.status,
        at: marketing.at?.toISOString() ?? null,
        by: marketing.by ?? null,
        evidence: marketing.evidence ?? null,
        form: form(marketing.formId),
        reviewNeeded: marketing.reviewNeeded ?? false,
      },
      deleted: contact.state === 'deleted',
    };
  }

  async activity(
    scope: WorkspaceScope,
    entries: ContactActivityEntry[],
    notes: ContactNote[],
  ): Promise<ContactActivity[]> {
    const { membership } = scope;
    const seesResponses = allows(membership, 'submissions.read');
    const [person, form] = await Promise.all([
      this.people(entries.flatMap(({ userId, assigneeId }) => [userId, assigneeId])),
      this.formNames(
        scope,
        entries.map(({ formId }) => formId),
      ),
    ]);
    const texts = new Map(notes.map((note) => [note._id, note]));
    return entries.map((entry) => {
      const note = entry.noteId ? texts.get(entry.noteId) : undefined;
      const responseDeleted = entry.responseDeletedAt !== undefined;
      return {
        id: entry._id,
        type: entry.type,
        at: entry.at.toISOString(),
        actor: person(entry.userId),
        form: form(entry.formId),
        submissionId: seesResponses && !responseDeleted ? (entry.submissionId ?? null) : null,
        responseDeleted,
        source: sourceView(entry.converting),
        note: note
          ? {
              id: note._id,
              text: note.text,
              editedAt: note.editedAt?.toISOString() ?? null,
              mine: note.userId === membership.userId,
            }
          : null,
        changes: entry.changes ?? [],
        assignee: person(entry.assigneeId),
      };
    });
  }

  /** Members who may see contacts, so can be given one. */
  async owners(scope: WorkspaceScope): Promise<Person[]> {
    const members = (
      await this.workspacesRepository.memberships(scope).find({}, { limit: 1_000 }).toArray()
    ).filter((membership) => allows(membership, 'contacts.read'));
    const person = await this.people(members.map(({ userId }) => userId));
    return members
      .flatMap(({ userId }) => person(userId) ?? [])
      .sort((one, other) => (one.name ?? one.email).localeCompare(other.name ?? other.email));
  }
}
