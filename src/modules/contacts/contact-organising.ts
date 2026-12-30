import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import {
  contactLimits,
  type ContactOptions,
  type ContactView,
  type ContactViewInput,
  type Permission,
} from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import { normalised } from '../../common/text.js';
import { ApiException } from '../../common/http.js';
import { Database, duplicateOn } from '../../database/database.js';
import { AccessService, allows } from '../../platform/access/access.service.js';
import { systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { GiveUp, JobQueue } from '../../platform/jobs/job-queue.js';
import { JobRunner } from '../../platform/jobs/job-runner.js';
import { FormCatalog } from '../form-catalog/index.js';
import { WebsiteCatalog } from '../websites/index.js';
import { ContactPresenter } from './contact-presenter.js';

import {
  contactIndexes,
  ContactsRepository,
  type StoredContactView,
} from './contacts.repository.js';

export const untagJob = 'contacts.untag';
const choices = 1_000;

const tagTaken = () =>
  new ApiException(409, 'conflict', 'There’s already a tag with this name.', {
    name: 'There’s already a tag with this name.',
  });
const tagMissing = () => new ApiException(404, 'not_found', 'Tag not found.');
const viewMissing = () => new ApiException(404, 'not_found', 'View not found.');

const viewOf = (view: StoredContactView, userId: string): ContactView => ({
  id: view._id,
  name: view.name,
  shared: view.shared,
  filters: view.filters,
  sort: view.sort,
  direction: view.direction,
  columns: view.columns,
  mine: view.userId === userId,
});

/** How a workspace organises its contacts: tags, saved views, and the choices filters offer. */
@Injectable()
export class ContactOrganising implements OnModuleInit {
  constructor(
    private readonly repository: ContactsRepository,
    private readonly presenter: ContactPresenter,
    private readonly forms: FormCatalog,
    private readonly websites: WebsiteCatalog,
    private readonly db: Database,
    private readonly access: AccessService,
    private readonly jobs: JobQueue,
    private readonly runner: JobRunner,
  ) {}

  onModuleInit() {
    this.runner.register(untagJob, async ({ orgId, payload }) => {
      const tagId = payload['tagId'];
      if (!orgId || typeof tagId !== 'string') {
        throw new GiveUp('invalid_payload');
      }
      await this.repository
        .contacts(systemScope(orgId, 'job'))
        .updateMany({ tagIds: tagId }, { $pull: { tagIds: tagId }, $inc: { lockSequence: 1 } });
    });
  }

  async options(orgId: string, userId: string): Promise<ContactOptions> {
    const scope = await this.access.require(orgId, userId, 'contacts.read');
    const [people, tags, forms, websites, views] = await Promise.all([
      this.presenter.owners(scope),
      this.repository
        .tags(scope)
        .find({}, { sort: { key: 1 }, limit: contactLimits.workspaceTags })
        .toArray(),
      this.forms.names(scope, choices),
      this.websites.summaries(scope, { limit: choices }),
      this.repository
        .views(scope)
        .find(
          { $or: [{ userId }, { shared: true }] },
          { sort: { name: 1, _id: 1 }, limit: contactLimits.views * 2 },
        )
        .toArray(),
    ]);
    return {
      people,
      tags: tags.map(({ _id, name }) => ({ id: _id, name })),
      forms: forms.map(({ _id, name }) => ({ id: _id, name })),
      websites: websites.map(({ _id, name }) => ({ id: _id, name })),
      views: views.map((view) => viewOf(view, userId)),
    };
  }

  private change<T>(
    orgId: string,
    userId: string,
    permission: Permission,
    work: (scope: WorkspaceScope, session: ClientSession) => Promise<T>,
  ) {
    return this.db
      .transaction(async (session) =>
        work(
          await this.access.require(orgId, userId, permission, { session, lock: true }),
          session,
        ),
      )
      .catch((error: unknown) => {
        throw duplicateOn(error, contactIndexes.tag) ? tagTaken() : error;
      });
  }

  createTag(orgId: string, userId: string, name: string) {
    return this.change(orgId, userId, 'contacts.edit', async (scope, session) => {
      const tags = this.repository.tags(scope);
      const key = normalised(name);
      const existing = await tags.findOne({ key }, { session });
      if (existing) {
        throw tagTaken();
      }
      if ((await tags.countDocuments({}, { session })) >= contactLimits.workspaceTags) {
        throw new ApiException(
          422,
          'validation_failed',
          `A workspace can have ${contactLimits.workspaceTags} tags. Delete one first.`,
          { name: 'Delete a tag first.' },
        );
      }
      const _id = randomUUID();
      await tags.insertOne(
        { _id, orgId, name, key, createdBy: userId, createdAt: new Date() },
        { session },
      );
      return { id: _id, name };
    });
  }

  renameTag(orgId: string, userId: string, tagId: string, name: string) {
    return this.change(orgId, userId, 'contacts.settings', async (scope, session) => {
      const { matchedCount } = await this.repository
        .tags(scope)
        .updateOne({ _id: tagId }, { $set: { name, key: normalised(name) } }, { session });
      if (matchedCount === 0) {
        throw tagMissing();
      }
      return { id: tagId, name };
    });
  }

  /** The tag goes at once; a job then takes it off the contacts that had it. */
  deleteTag(orgId: string, userId: string, tagId: string) {
    return this.change(orgId, userId, 'contacts.settings', async (scope, session) => {
      const { deletedCount } = await this.repository
        .tags(scope)
        .deleteOne({ _id: tagId }, { session });
      if (deletedCount === 0) {
        throw tagMissing();
      }
      await this.jobs.enqueue(session, {
        key: `${untagJob}:${tagId}`,
        type: untagJob,
        orgId,
        payload: { tagId },
      });
      return { ok: true as const };
    });
  }

  createView(orgId: string, userId: string, input: ContactViewInput) {
    const permission = input.shared ? 'contacts.settings' : 'contacts.read';
    return this.change(orgId, userId, permission, async (scope, session) => {
      const views = this.repository.views(scope);
      const owned = input.shared ? { shared: true } : { userId, shared: false };
      if ((await views.countDocuments(owned, { session })) >= contactLimits.views) {
        throw new ApiException(422, 'validation_failed', 'Delete a saved view first.', {
          name: 'Delete a saved view first.',
        });
      }
      const now = new Date();
      const view = { ...input, _id: randomUUID(), orgId, userId, createdAt: now, updatedAt: now };
      await views.insertOne(view, { session });
      return viewOf(view, userId);
    });
  }

  /** One's own view, or a shared one for those who manage contact settings. */
  private async requireView(
    scope: WorkspaceScope,
    userId: string,
    viewId: string,
    session: ClientSession,
  ) {
    const view = await this.repository.views(scope).findOne({ _id: viewId }, { session });
    if (!view || (!view.shared && view.userId !== userId)) {
      throw viewMissing();
    }
    if (view.shared && !allows(scope.membership, 'contacts.settings')) {
      throw new ApiException(403, 'forbidden', 'You can’t change views shared with everyone.');
    }
    return view;
  }

  updateView(orgId: string, userId: string, viewId: string, input: ContactViewInput) {
    const permission = input.shared ? 'contacts.settings' : 'contacts.read';
    return this.change(orgId, userId, permission, async (scope, session) => {
      const view = await this.requireView(scope, userId, viewId, session);
      const changes = { ...input, updatedAt: new Date() };
      await this.repository.views(scope).updateOne({ _id: viewId }, { $set: changes }, { session });
      return viewOf({ ...view, ...changes }, userId);
    });
  }

  deleteView(orgId: string, userId: string, viewId: string) {
    return this.change(orgId, userId, 'contacts.read', async (scope, session) => {
      await this.requireView(scope, userId, viewId, session);
      await this.repository.views(scope).deleteOne({ _id: viewId }, { session });
      return { ok: true as const };
    });
  }
}
