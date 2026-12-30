import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { crossTenant, systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { FormsRepository } from './forms.repository.js';

const sessionOption = (session?: ClientSession) => (session ? { session } : {});

/**
 * What modules outside the forms context may know and do about forms and their published
 * versions: intake, responses, notifications and personal data. Each operation is scoped to one
 * workspace, except finding a published form by its public identifier, which yields the scope.
 */
@Injectable()
export class FormCatalog {
  constructor(private readonly formsRepository: FormsRepository) {}

  /**
   * A form by its public identifier, with the scope of its own workspace: the one way public
   * intake learns which workspace it is serving. The identifier is not a credential; intake
   * still checks the form's state, version and eligibility.
   */
  async findPublished(publicId: string) {
    const form = await this.formsRepository
      .forms(crossTenant('public_form_lookup'))
      .findOne({ publicId });
    return form && { form, scope: systemScope(form.orgId, 'public_form') };
  }

  findForApiIntake(scope: WorkspaceScope, websiteId: string, publicId: string) {
    return this.formsRepository.forms(scope).findOne({ websiteId, publicId });
  }

  find(scope: WorkspaceScope, formId: string, session?: ClientSession) {
    return this.formsRepository.forms(scope).findOne({ _id: formId }, sessionOption(session));
  }

  findMany(scope: WorkspaceScope, formIds: Iterable<string>, session?: ClientSession) {
    return this.formsRepository
      .forms(scope)
      .find({ _id: { $in: [...new Set(formIds)] } }, sessionOption(session))
      .toArray();
  }

  /** Names, status and website, for labels. */
  labels(scope: WorkspaceScope, formIds: Iterable<string>) {
    return this.formsRepository
      .forms(scope)
      .find(
        { _id: { $in: [...new Set(formIds)] } },
        { projection: { name: 1, status: 1, websiteId: 1 } },
      )
      .toArray();
  }

  /** Every form that was ever open to answers, by name, for filters. */
  names(scope: WorkspaceScope, limit: number) {
    return this.formsRepository
      .forms(scope)
      .find(
        { currentVersionId: { $exists: true } },
        { projection: { name: 1 }, sort: { name: 1, _id: 1 }, limit },
      )
      .toArray();
  }

  /** Forms that aren't archived, by name, and whether each asks for an email address. */
  async usable(scope: WorkspaceScope, limit: number) {
    const forms = await this.formsRepository
      .forms(scope)
      .find(
        { status: { $ne: 'archived' } },
        {
          projection: { name: 1, status: 1, currentVersionId: 1, 'draft.emailFieldId': 1 },
          sort: { name: 1, _id: 1 },
          limit,
        },
      )
      .toArray();
    const versions = await this.formsRepository
      .formVersions(scope)
      .find(
        { _id: { $in: forms.flatMap(({ currentVersionId }) => currentVersionId ?? []) } },
        { projection: { 'definition.emailFieldId': 1 } },
      )
      .toArray();
    const published = new Map(
      versions.map(({ _id, definition }) => [_id, Boolean(definition.emailFieldId)]),
    );
    return forms.map(({ _id, name, status, currentVersionId, draft }) => ({
      id: _id,
      name,
      status,
      asksForEmail: currentVersionId
        ? (published.get(currentVersionId) ?? false)
        : Boolean(draft.emailFieldId),
    }));
  }

  /** Published forms still in use, by name, with their public identifiers for links. */
  published(scope: WorkspaceScope, options: { ids: Iterable<string> } | { limit: number }) {
    const cursor = this.formsRepository.forms(scope).find(
      {
        currentVersionId: { $exists: true },
        status: { $ne: 'archived' },
        ...('ids' in options && { _id: { $in: [...new Set(options.ids)] } }),
      },
      { projection: { name: 1, publicId: 1 }, sort: { name: 1, _id: 1 } },
    );
    return ('limit' in options ? cursor.limit(options.limit) : cursor).toArray();
  }

  /** A published version; with `formId`, only if it belongs to that form. */
  version(scope: WorkspaceScope, versionId: string, formId?: string, session?: ClientSession) {
    return this.formsRepository
      .formVersions(scope)
      .findOne({ _id: versionId, ...(formId && { formId }) }, sessionOption(session));
  }

  /** Published versions by ID, newest first. */
  versions(scope: WorkspaceScope, versionIds: Iterable<string>, session?: ClientSession) {
    return this.formsRepository
      .formVersions(scope)
      .find(
        { _id: { $in: [...new Set(versionIds)] } },
        { ...sessionOption(session), sort: { version: -1 } },
      )
      .toArray();
  }

  /**
   * Writes the form inside intake's transaction, so a close, archive or publish at the same
   * moment conflicts with the submission. Returns the form as it now is.
   */
  lockIntake(scope: WorkspaceScope, formId: string, session: ClientSession) {
    return this.formsRepository
      .forms(scope)
      .findOneAndUpdate(
        { _id: formId },
        { $inc: { intakeSequence: 1 } },
        { session, returnDocument: 'after' },
      );
  }

  /** Writes the form as a lock for a dashboard change, without changing what editors see. */
  lockForChange(scope: WorkspaceScope, formId: string, session: ClientSession) {
    return this.formsRepository
      .forms(scope)
      .findOneAndUpdate(
        { _id: formId },
        { $inc: { lockSequence: 1 } },
        { session, returnDocument: 'after' },
      );
  }

  /** Who hears about new responses: a form setting, changed as a new revision of the form. */
  async setRecipients(
    scope: WorkspaceScope,
    formId: string,
    userIds: string[],
    session: ClientSession,
  ) {
    await this.formsRepository
      .forms(scope)
      .updateOne(
        { _id: formId },
        { $set: { notifyUserIds: userIds, updatedAt: new Date() }, $inc: { revision: 1 } },
        { session },
      );
  }
}
