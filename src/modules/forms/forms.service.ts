import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import {
  createForm,
  fieldId,
  formDefinition,
  formDraft,
  optionId,
  publishForm,
  publishProblems,
  renameForm,
  saveFormDraft,
  testSubmission,
  type FormDetail,
  type FormDraft,
  type FormDraftInput,
  type FormPageQuery,
  type FormRow,
  collectionBlockers,
} from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import type { z } from 'zod';
import { ApiException } from '../../common/http.js';
import { type Config, CONFIG } from '../../config/config.js';
import { UsersRepository } from '../../core/users.repository.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database, duplicateOn } from '../../database/database.js';
import { AccessService } from '../../platform/access/access.service.js';
import type { AuditAction } from '../../platform/audit/audit.repository.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { type Form, formIndexes, FormsRepository } from '../form-catalog/forms.repository.js';
import { embedScriptPath, formPagePath } from '../hosted-forms/hosted-assets.js';
import { matchesText, paginate } from '../organizations/team-directory.js';
import { collectionStateOf } from '../privacy/collection-state.js';
import { PrivacyRepository } from '../privacy/privacy.repository.js';
import { SubmissionService } from '../submissions/submissions.service.js';
import { WebsitesRepository } from '../websites/websites.repository.js';

/** Draft, live and closed forms a website may have at once. Archived forms don't count. */
export const formsPerWebsite = 50;
const versionsShown = 20;

const formMissing = () => new ApiException(404, 'not_found', 'Form not found.');
const websiteMissing = () => new ApiException(404, 'not_found', 'Website not found.');
const staleRefusal = () =>
  new ApiException(
    409,
    'stale_form',
    'This form changed since you opened it. Reload it and try again.',
  );
const archivedRefusal = () =>
  new ApiException(409, 'form_archived', 'This form is archived. Restore it to make changes.');
const websiteArchived = () =>
  new ApiException(
    409,
    'website_archived',
    'This form’s website is archived. Restore the website first.',
  );
const limitRefusal = () =>
  new ApiException(
    409,
    'form_limit',
    `A website can have ${formsPerWebsite} forms that aren’t archived. Archive one to add another.`,
  );
const invalidDraft = (message: string) =>
  new ApiException(422, 'validation_failed', message, { draft: message });

const newFieldId = () => fieldId.parse(`fld_${randomBytes(12).toString('base64url')}`);
const newOptionId = () => optionId.parse(`opt_${randomBytes(12).toString('base64url')}`);
const newPublicId = () => randomBytes(16).toString('base64url');
const digestOf = (websiteId: string, name: string) =>
  createHash('sha256')
    .update(JSON.stringify([websiteId, name]))
    .digest('hex');

/** What a new form starts with: an email field, and privacy details still to write. */
const starterDraft = (name: string): FormDraft => {
  const emailId = newFieldId();
  return {
    title: name,
    successMessage: 'Thank you. We’ve received your response.',
    fields: [{ id: emailId, type: 'email', label: 'Email address', required: true }],
    emailFieldId: emailId,
    privacy: {
      purpose: '',
      lawfulBasis: null,
      notice: '',
      policyUrl: null,
      retentionDays: null,
      marketingConsent: null,
    },
  };
};

/**
 * Turns an editor's draft into a stored one. Fields and options the editor added (`new_`
 * references) get new identifiers. Any other identifier must belong to the current draft, to a
 * field of the same type, so a removed field can never come back with its old identity.
 */
export const resolveDraft = (current: FormDraft, input: FormDraftInput): FormDraft => {
  const existing = new Map(current.fields.map((field) => [field.id, field]));
  const minted = new Map<string, string>();
  const fields = input.fields.map((field) => {
    let resolvedId: string;
    if (field.id.startsWith('new_')) {
      resolvedId = newFieldId();
      minted.set(field.id, resolvedId);
    } else {
      const previous = existing.get(field.id);
      if (!previous || previous.type !== field.type) {
        throw invalidDraft(
          'A field changed or was removed elsewhere. Reload the form and try again.',
        );
      }
      resolvedId = field.id;
    }
    if (!('options' in field)) {
      return { ...field, id: resolvedId };
    }
    const previous = existing.get(field.id);
    const known = new Set(
      previous && 'options' in previous ? previous.options.map(({ id: key }) => key) : [],
    );
    const options = field.options.map((choice) => {
      if (choice.id.startsWith('new_')) {
        return { ...choice, id: newOptionId() };
      }
      if (!known.has(choice.id)) {
        throw invalidDraft(
          'An option changed or was removed elsewhere. Reload the form and try again.',
        );
      }
      return choice;
    });
    return { ...field, id: resolvedId, options };
  });
  const emailFieldId =
    input.emailFieldId === null ? null : (minted.get(input.emailFieldId) ?? input.emailFieldId);
  const result = formDraft.safeParse({ ...input, fields, emailFieldId });
  if (!result.success) {
    throw invalidDraft('Check the form and try again.');
  }
  return result.data;
};

@Injectable()
export class FormsService {
  constructor(
    private readonly formsRepository: FormsRepository,
    private readonly websitesRepository: WebsitesRepository,
    private readonly privacyRepository: PrivacyRepository,
    private readonly workspacesRepository: WorkspacesRepository,
    private readonly usersRepository: UsersRepository,
    private readonly db: Database,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly submissions: SubmissionService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async list(orgId: string, userId: string, query: FormPageQuery) {
    await this.access.require(orgId, userId, 'forms.read');
    type Row = Omit<FormRow, 'updatedAt'> & { updatedAt: Date };
    const statuses: Form['status'][] =
      query.status === 'archived' ? ['archived'] : ['draft', 'live', 'closed'];
    const result = await paginate<Row>(
      (pipeline, options) =>
        this.formsRepository.forms
          .aggregate<{ items: Row[]; count: { total: number }[] }>(pipeline, options)
          .toArray(),
      [
        {
          $match: {
            orgId,
            status: { $in: statuses },
            ...(query.websiteId && { websiteId: query.websiteId }),
          },
        },
        ...matchesText(query.q, ['name']),
        {
          $lookup: {
            from: this.websitesRepository.websites.collectionName,
            localField: 'websiteId',
            foreignField: '_id',
            pipeline: [{ $match: { orgId } }, { $project: { name: 1 } }],
            as: 'website',
          },
        },
        { $set: { website: { $first: '$website' }, nameOrder: { $toLower: '$name' } } },
      ],
      query,
      { name: 'nameOrder', updatedAt: 'updatedAt' }[query.sort],
      {
        _id: 0,
        id: '$_id',
        name: 1,
        status: 1,
        website: { id: '$website._id', name: '$website.name' },
        currentVersion: { $ifNull: ['$currentVersion', null] },
        updatedAt: 1,
      },
    );
    return {
      ...result,
      items: result.items.map(({ updatedAt, ...row }) => ({
        ...row,
        updatedAt: updatedAt.toISOString(),
      })),
    };
  }

  async get(orgId: string, userId: string, formId: string) {
    await this.access.require(orgId, userId, 'forms.read');
    return this.view(orgId, formId);
  }

  private async view(orgId: string, formId: string): Promise<FormDetail> {
    const form = await this.formsRepository.forms.findOne({ _id: formId, orgId });
    if (!form) {
      throw formMissing();
    }
    const [website, verified, versions, privacy, organization] = await Promise.all([
      this.websitesRepository.websites.findOne({ _id: form.websiteId, orgId }),
      this.websitesRepository.websiteDomains.findOne({
        orgId,
        websiteId: form.websiteId,
        status: 'verified',
      }),
      this.formsRepository.formVersions
        .find({ formId, orgId }, { sort: { version: -1 }, limit: versionsShown })
        .toArray(),
      this.privacyRepository.privacySettings.findOne({ orgId }),
      this.workspacesRepository.organizations.findOne(
        { _id: orgId },
        { projection: { collectionHold: 1 } },
      ),
    ]);
    if (!website) {
      throw formMissing();
    }
    const publishers = await this.usersRepository.users
      .find(
        { _id: { $in: [...new Set(versions.map((version) => version.publishedBy))] } },
        { projection: { email: 1, firstName: 1, lastName: 1 } },
      )
      .toArray();
    const current = versions.find((version) => version._id === form.currentVersionId);
    // The published version's policy link is what people see; before publishing, the draft's.
    const blockers = collectionBlockers(
      privacy,
      collectionStateOf(organization, privacy, this.config),
      (current?.definition ?? form.draft).privacy.policyUrl,
    );
    return {
      id: form._id,
      name: form.name,
      status: form.status,
      publicId: form.publicId,
      links: this.config.publicOrigin
        ? {
            page: new URL(formPagePath(form.publicId), this.config.publicOrigin).href,
            embedScript: new URL(embedScriptPath, this.config.publicOrigin).href,
          }
        : null,
      revision: form.revision,
      draftRevision: form.draftRevision,
      website: {
        id: website._id,
        name: website.name,
        status: website.status,
        productionEligible: website.status === 'active' && verified !== null,
      },
      collection: { ready: blockers.length === 0, blockers },
      draft: form.draft,
      draftChanged: !current || !isDeepStrictEqual(current.definition, form.draft),
      currentVersion: form.currentVersion ?? null,
      problems: publishProblems(form.draft),
      versions: versions.map((version) => {
        const person = publishers.find((user) => user._id === version.publishedBy);
        const name = [person?.firstName, person?.lastName].filter(Boolean).join(' ').trim();
        return {
          id: version._id,
          version: version.version,
          publishedAt: version.publishedAt.toISOString(),
          publishedBy: person ? { id: person._id, name: name || null, email: person.email } : null,
          retiredAt: version.retiredAt?.toISOString() ?? null,
        };
      }),
      createdAt: form.createdAt.toISOString(),
      updatedAt: form.updatedAt.toISOString(),
      archivedAt: form.archivedAt?.toISOString() ?? null,
    };
  }

  /**
   * Writes the website inside the transaction, so every change that counts its forms serializes
   * with the others, and the website must be active.
   */
  private async lockWebsite(orgId: string, websiteId: string, session: ClientSession) {
    const website = await this.websitesRepository.websites.findOneAndUpdate(
      { _id: websiteId, orgId },
      { $inc: { formRevision: 1 } },
      { session, returnDocument: 'after' },
    );
    if (!website) {
      throw websiteMissing();
    }
    if (website.status !== 'active') {
      throw websiteArchived();
    }
    const counted = await this.formsRepository.forms.countDocuments(
      { orgId, websiteId, status: { $ne: 'archived' } },
      { session },
    );
    return { available: formsPerWebsite - counted };
  }

  /**
   * Reads the form for a change, inside the transaction, refusing a stale revision. It writes a
   * lock counter, not the revision, so a concurrent change conflicts but a no-op changes nothing
   * an editor can see.
   */
  private async lockForm(
    orgId: string,
    formId: string,
    session: ClientSession,
    expect: { revision?: number; draftRevision?: number } = {},
  ) {
    const form = await this.formsRepository.forms.findOneAndUpdate(
      { _id: formId, orgId },
      { $inc: { lockSequence: 1 } },
      { session, returnDocument: 'after' },
    );
    if (!form) {
      throw formMissing();
    }
    if (
      (expect.revision !== undefined && form.revision !== expect.revision) ||
      (expect.draftRevision !== undefined && form.draftRevision !== expect.draftRevision)
    ) {
      throw staleRefusal();
    }
    return form;
  }

  private record(
    session: ClientSession,
    orgId: string,
    userId: string,
    action: AuditAction,
    formId: string,
    context: string,
    details?: Record<string, string | number | boolean | null>,
  ) {
    return this.audit.record(session, {
      scope: 'workspace',
      orgId,
      actorUserId: userId,
      action,
      resource: { type: 'form', id: formId },
      ...(details && { details }),
      requestId: context,
    });
  }

  async create(
    orgId: string,
    userId: string,
    input: z.infer<typeof createForm>,
    context: string,
  ): Promise<{ form: FormDetail; replayed: boolean }> {
    await this.access.require(orgId, userId, 'forms.manage');
    const key = { orgId, createdBy: userId, operationId: input.operationId };
    const requestDigest = digestOf(input.websiteId, input.name);
    const replay = (previous: Form) => {
      if (previous.requestDigest !== requestDigest) {
        throw new ApiException(
          409,
          'operation_conflict',
          'This request was already used with different details.',
        );
      }
      return { formId: previous._id, replayed: true };
    };
    let outcome: { formId: string; replayed: boolean };
    try {
      outcome = await this.db.transaction(async (session) => {
        await this.access.require(orgId, userId, 'forms.manage', { session, lock: true });
        const previous = await this.formsRepository.forms.findOne(key, { session });
        if (previous) {
          return replay(previous);
        }
        const { available } = await this.lockWebsite(orgId, input.websiteId, session);
        if (available <= 0) {
          throw limitRefusal();
        }
        const now = new Date();
        const form: Form = {
          _id: randomUUID(),
          ...key,
          websiteId: input.websiteId,
          publicId: newPublicId(),
          name: input.name,
          status: 'draft',
          draft: starterDraft(input.name),
          draftRevision: 0,
          revision: 0,
          // The creator hears about responses until someone changes who does.
          notifyUserIds: [userId],
          createdAt: now,
          updatedAt: now,
          requestDigest,
        };
        await this.formsRepository.forms.insertOne(form, { session });
        await this.record(session, orgId, userId, 'form.created', form._id, context, {
          name: form.name,
        });
        return { formId: form._id, replayed: false };
      });
    } catch (error) {
      if (!duplicateOn(error, formIndexes.formOperation)) {
        throw error;
      }
      const previous = await this.formsRepository.forms.findOne(key);
      if (!previous) {
        throw error;
      }
      outcome = replay(previous);
    }
    return { form: await this.view(orgId, outcome.formId), replayed: outcome.replayed };
  }

  async rename(
    orgId: string,
    userId: string,
    formId: string,
    { revision, name }: z.infer<typeof renameForm>,
    context: string,
  ) {
    await this.db.transaction(async (session) => {
      await this.access.require(orgId, userId, 'forms.manage', { session, lock: true });
      const form = await this.lockForm(orgId, formId, session, { revision });
      if (form.status === 'archived') {
        throw archivedRefusal();
      }
      if (form.name === name) {
        return;
      }
      await this.formsRepository.forms.updateOne(
        { _id: formId, orgId },
        { $set: { name, updatedAt: new Date() }, $inc: { revision: 1 } },
        { session },
      );
      await this.record(session, orgId, userId, 'form.renamed', formId, context, {
        previousName: form.name,
        name,
      });
    });
    return this.view(orgId, formId);
  }

  /** Saves the draft. Published versions are untouched until the draft is published. */
  async saveDraft(
    orgId: string,
    userId: string,
    formId: string,
    { draftRevision, draft }: z.infer<typeof saveFormDraft>,
  ) {
    await this.db.transaction(async (session) => {
      await this.access.require(orgId, userId, 'forms.manage', { session, lock: true });
      const form = await this.lockForm(orgId, formId, session, { draftRevision });
      if (form.status === 'archived') {
        throw archivedRefusal();
      }
      await this.formsRepository.forms.updateOne(
        { _id: formId, orgId },
        {
          $set: { draft: resolveDraft(form.draft, draft), updatedAt: new Date() },
          $inc: { draftRevision: 1, revision: 1 },
        },
        { session },
      );
    });
    return this.view(orgId, formId);
  }

  /**
   * Publishes exactly the draft revision the editor saw as a new, immutable version. The previous
   * version is retired; attempts already begun on it are still accepted for their lifetime.
   * Publishing an unchanged draft is a no-op.
   */
  async publish(
    orgId: string,
    userId: string,
    formId: string,
    { draftRevision }: z.infer<typeof publishForm>,
    context: string,
  ) {
    await this.db.transaction(async (session) => {
      await this.access.require(orgId, userId, 'forms.manage', { session, lock: true });
      const form = await this.lockForm(orgId, formId, session, { draftRevision });
      if (form.status === 'archived') {
        throw archivedRefusal();
      }
      const website = await this.websitesRepository.websites.findOne(
        { _id: form.websiteId, orgId },
        { session },
      );
      if (website?.status !== 'active') {
        throw websiteArchived();
      }
      const definition = formDefinition.safeParse(form.draft);
      if (!definition.success) {
        throw invalidDraft('Fix the problems listed before publishing.');
      }
      const current = form.currentVersionId
        ? await this.formsRepository.formVersions.findOne(
            { _id: form.currentVersionId, orgId },
            { session },
          )
        : null;
      if (current && isDeepStrictEqual(current.definition, definition.data)) {
        return;
      }
      const now = new Date();
      const version = (form.currentVersion ?? 0) + 1;
      const versionId = randomUUID();
      await this.formsRepository.formVersions.insertOne(
        {
          _id: versionId,
          orgId,
          websiteId: form.websiteId,
          formId,
          version,
          definition: definition.data,
          publishedBy: userId,
          publishedAt: now,
        },
        { session },
      );
      if (current) {
        await this.formsRepository.formVersions.updateOne(
          { _id: current._id, orgId },
          { $set: { retiredAt: now } },
          { session },
        );
      }
      await this.formsRepository.forms.updateOne(
        { _id: formId, orgId },
        {
          $set: {
            currentVersionId: versionId,
            currentVersion: version,
            updatedAt: now,
            // A closed form stays closed: publishing prepares the next version without reopening.
            ...(form.status === 'draft' && { status: 'live' as const }),
          },
          $inc: { revision: 1 },
        },
        { session },
      );
      await this.record(session, orgId, userId, 'form.published', formId, context, { version });
    });
    return this.view(orgId, formId);
  }

  /** Moves the form between states. Repeating a transition already made changes nothing. */
  private async transition(
    orgId: string,
    userId: string,
    formId: string,
    context: string,
    change: {
      action: AuditAction;
      target: Form['status'];
      from: Form['status'][];
      check?: (form: Form, session: ClientSession) => Promise<void>;
    },
  ) {
    await this.db.transaction(async (session) => {
      await this.access.require(orgId, userId, 'forms.manage', { session, lock: true });
      const form = await this.lockForm(orgId, formId, session);
      if (form.status === change.target) {
        return;
      }
      if (!change.from.includes(form.status)) {
        throw form.status === 'archived'
          ? archivedRefusal()
          : new ApiException(409, 'conflict', 'This form can’t make that change right now.');
      }
      await change.check?.(form, session);
      const now = new Date();
      await this.formsRepository.forms.updateOne(
        { _id: formId, orgId },
        change.target === 'archived'
          ? {
              $set: { status: change.target, archivedAt: now, updatedAt: now },
              $inc: { revision: 1 },
            }
          : {
              $set: { status: change.target, updatedAt: now },
              $unset: { archivedAt: '' },
              $inc: { revision: 1 },
            },
        { session },
      );
      await this.record(session, orgId, userId, change.action, formId, context);
    });
    return this.view(orgId, formId);
  }

  close(orgId: string, userId: string, formId: string, context: string) {
    return this.transition(orgId, userId, formId, context, {
      action: 'form.closed',
      target: 'closed',
      from: ['live'],
    });
  }

  reopen(orgId: string, userId: string, formId: string, context: string) {
    return this.transition(orgId, userId, formId, context, {
      action: 'form.reopened',
      target: 'live',
      from: ['closed'],
      check: async (form, session) => {
        const website = await this.websitesRepository.websites.findOne(
          { _id: form.websiteId, orgId },
          { session },
        );
        if (website?.status !== 'active') {
          throw websiteArchived();
        }
      },
    });
  }

  archive(orgId: string, userId: string, formId: string, context: string) {
    return this.transition(orgId, userId, formId, context, {
      action: 'form.archived',
      target: 'archived',
      from: ['draft', 'live', 'closed'],
    });
  }

  /** Restores an archived form as closed if it was ever published, otherwise as a draft. */
  async restore(orgId: string, userId: string, formId: string, context: string) {
    const form = await this.formsRepository.forms.findOne({ _id: formId, orgId });
    return this.transition(orgId, userId, formId, context, {
      action: 'form.restored',
      target: form?.currentVersionId ? 'closed' : 'draft',
      from: ['archived'],
      check: async (current, session) => {
        if (Boolean(current.currentVersionId) !== Boolean(form?.currentVersionId)) {
          throw staleRefusal();
        }
        const { available } = await this.lockWebsite(orgId, current.websiteId, session);
        if (available <= 0) {
          throw limitRefusal();
        }
      },
    });
  }

  async test(orgId: string, userId: string, formId: string, input: z.infer<typeof testSubmission>) {
    const { submissionId, replayed } = await this.submissions.submitTest({
      orgId,
      userId,
      formId,
      attemptId: input.attemptId,
      draftRevision: input.draftRevision,
      answers: input.answers,
      marketingConsent: input.marketingConsent,
    });
    return { submissionId, replayed };
  }
}
