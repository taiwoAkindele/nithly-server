import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import {
  canFill,
  createForm,
  effectiveMapping,
  fieldId,
  formDefinition,
  formDraft,
  mappingProblems,
  optionId,
  publishForm,
  publishProblems,
  renameForm,
  saveFormDraft,
  type ContactMapping,
  type ContactProperty,
  type FormDetail,
  type FormDraft,
  type FormDraftInput,
  type FormPageQuery,
  type FormRow,
} from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import type { z } from 'zod';
import { ApiException } from '../../common/http.js';
import { type Config, CONFIG } from '../../config/config.js';
import { UsersRepository } from '../../core/users.repository.js';
import { Database, duplicateOn } from '../../database/database.js';
import { AccessService } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import type { AuditAction } from '../../platform/audit/audit.repository.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { type Form, formIndexes, FormsRepository } from '../form-catalog/forms.repository.js';
import { withoutRetiredPrivacy } from '../form-catalog/index.js';
import { embedScriptPath, formPagePath } from '../hosted-forms/hosted-assets.js';
import { apiSubmissionPath } from '../../platform/public-host/public-host.js';
import { matchesText, paginate } from '../../common/pagination.js';
import { CollectionGate } from '../privacy/index.js';
import { WebsiteCatalog } from '../websites/index.js';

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

/** What a new form starts with: an email field, and the workspace's privacy settings. */
const starterDraft = (name: string): FormDraft => {
  const emailId = newFieldId();
  return {
    title: name,
    successMessage: 'Thank you. We’ve received your response.',
    fields: [{ id: emailId, type: 'email', label: 'Email address', required: true }],
    emailFieldId: emailId,
    privacy: {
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
export const resolveDraft = (
  current: FormDraft,
  input: FormDraftInput,
  /** Filled with the identifier each new field was given. */
  minted = new Map<string, string>(),
): FormDraft => {
  const existing = new Map(current.fields.map((field) => [field.id, field]));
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

/**
 * What each question saves to, once the draft is stored. A dashboard that doesn't send it keeps
 * what the questions still there had. Null: the form was never asked.
 */
export const resolveMapping = (
  current: ContactMapping | undefined,
  input: Record<string, ContactProperty> | null | undefined,
  draft: FormDraft,
  minted: ReadonlyMap<string, string>,
): ContactMapping | undefined => {
  const given = input === undefined ? current : (input ?? undefined);
  if (!given) {
    return undefined;
  }
  const types = new Map(draft.fields.map(({ id, type }) => [id, type]));
  return Object.fromEntries(
    Object.entries(given).flatMap(([key, property]) => {
      const id = minted.get(key) ?? key;
      const type = types.get(id);
      return type !== undefined && canFill(property, type) ? [[id, property]] : [];
    }),
  );
};

@Injectable()
export class FormsService {
  constructor(
    private readonly formsRepository: FormsRepository,
    private readonly websites: WebsiteCatalog,
    private readonly collection: CollectionGate,
    private readonly usersRepository: UsersRepository,
    private readonly db: Database,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async list(orgId: string, userId: string, query: FormPageQuery) {
    const scope = await this.access.require(orgId, userId, 'forms.read');
    type Row = Omit<FormRow, 'updatedAt' | 'website'> & { websiteId: string; updatedAt: Date };
    const statuses: Form['status'][] =
      query.status === 'archived' ? ['archived'] : ['draft', 'live', 'closed'];
    const result = await paginate<Row>(
      (pipeline, options) =>
        this.formsRepository
          .forms(scope)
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
        { $set: { nameOrder: { $toLower: '$name' } } },
      ],
      query,
      { name: 'nameOrder', updatedAt: 'updatedAt' }[query.sort],
      {
        _id: 0,
        id: '$_id',
        name: 1,
        status: 1,
        websiteId: 1,
        currentVersion: { $ifNull: ['$currentVersion', null] },
        updatedAt: 1,
      },
    );
    const names = await this.websites.names(
      scope,
      result.items.map(({ websiteId }) => websiteId),
    );
    return {
      ...result,
      items: result.items.map(({ updatedAt, websiteId, ...row }) => ({
        ...row,
        website: { id: websiteId, name: names.get(websiteId) ?? '' },
        updatedAt: updatedAt.toISOString(),
      })),
    };
  }

  async get(orgId: string, userId: string, formId: string) {
    const scope = await this.access.require(orgId, userId, 'forms.read');
    return this.view(scope, formId);
  }

  private async view(scope: WorkspaceScope, formId: string): Promise<FormDetail> {
    const form = await this.formsRepository.forms(scope).findOne({ _id: formId });
    if (!form) {
      throw formMissing();
    }
    const [website, verified, versions] = await Promise.all([
      this.websites.find(scope, form.websiteId),
      this.websites.verifiedHostnames(scope, form.websiteId),
      this.formsRepository
        .formVersions(scope)
        .find({ formId }, { sort: { version: -1 }, limit: versionsShown })
        .toArray(),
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
    const publicHost = this.config.surfaces.public;
    const draft = withoutRetiredPrivacy(form.draft);
    const { blockers } = await this.collection.eligibility(scope);
    return {
      id: form._id,
      name: form.name,
      status: form.status,
      publicId: form.publicId,
      links: this.config.surfaces.public
        ? {
            page: new URL(formPagePath(form.publicId), this.config.surfaces.public).href,
            embedScript: new URL(embedScriptPath, this.config.surfaces.public).href,
          }
        : null,
      revision: form.revision,
      draftRevision: form.draftRevision,
      website: {
        id: website._id,
        name: website.name,
        status: website.status,
        productionEligible: website.status === 'active' && verified.length > 0,
      },
      collection: { ready: blockers.length === 0, blockers },
      draft,
      contactMapping: form.contactMapping ?? null,
      draftChanged:
        !current ||
        !isDeepStrictEqual(withoutRetiredPrivacy(current.definition), draft) ||
        !isDeepStrictEqual(
          effectiveMapping(draft, current.contactMapping),
          effectiveMapping(draft, form.contactMapping),
        ),
      currentVersion: form.currentVersion ?? null,
      ...(current &&
        publicHost &&
        form.status === 'live' && {
          apiGuide: {
            endpoint: new URL(apiSubmissionPath(form.publicId), publicHost).href,
            version: current.version,
            fields: current.definition.fields.map(({ id, label, type, required, ...settings }) => ({
              id,
              label,
              type,
              required,
              ...('options' in settings && { options: settings.options }),
            })),
            consentWording: current.definition.privacy.marketingConsent?.wording ?? null,
          },
        }),
      problems: [
        ...publishProblems(draft),
        ...mappingProblems(form.contactMapping ?? {}, draft.fields),
      ],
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
  private async lockWebsite(scope: WorkspaceScope, websiteId: string, session: ClientSession) {
    const website = await this.websites.lockForForms(scope, websiteId, session);
    if (!website) {
      throw websiteMissing();
    }
    if (website.status !== 'active') {
      throw websiteArchived();
    }
    const counted = await this.formsRepository
      .forms(scope)
      .countDocuments({ websiteId, status: { $ne: 'archived' } }, { session });
    return { available: formsPerWebsite - counted };
  }

  /**
   * Reads the form for a change, inside the transaction, refusing a stale revision. It writes a
   * lock counter, not the revision, so a concurrent change conflicts but a no-op changes nothing
   * an editor can see.
   */
  private async lockForm(
    scope: WorkspaceScope,
    formId: string,
    session: ClientSession,
    expect: { revision?: number; draftRevision?: number } = {},
  ) {
    const form = await this.formsRepository
      .forms(scope)
      .findOneAndUpdate(
        { _id: formId },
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
    const scope = await this.access.require(orgId, userId, 'forms.manage');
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
        const locked = await this.access.require(orgId, userId, 'forms.manage', {
          session,
          lock: true,
        });
        const previous = await this.formsRepository.forms(locked).findOne(key, { session });
        if (previous) {
          return replay(previous);
        }
        const { available } = await this.lockWebsite(locked, input.websiteId, session);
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
        await this.formsRepository.forms(locked).insertOne(form, { session });
        await this.record(session, orgId, userId, 'form.created', form._id, context, {
          name: form.name,
        });
        return { formId: form._id, replayed: false };
      });
    } catch (error) {
      if (!duplicateOn(error, formIndexes.formOperation)) {
        throw error;
      }
      const previous = await this.formsRepository.forms(scope).findOne(key);
      if (!previous) {
        throw error;
      }
      outcome = replay(previous);
    }
    return { form: await this.view(scope, outcome.formId), replayed: outcome.replayed };
  }

  async rename(
    orgId: string,
    userId: string,
    formId: string,
    { revision, name }: z.infer<typeof renameForm>,
    context: string,
  ) {
    const scope = await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'forms.manage', {
        session,
        lock: true,
      });
      const form = await this.lockForm(scope, formId, session, { revision });
      if (form.status === 'archived') {
        throw archivedRefusal();
      }
      if (form.name === name) {
        return scope;
      }
      await this.formsRepository
        .forms(scope)
        .updateOne(
          { _id: formId, orgId },
          { $set: { name, updatedAt: new Date() }, $inc: { revision: 1 } },
          { session },
        );
      await this.record(session, orgId, userId, 'form.renamed', formId, context, {
        previousName: form.name,
        name,
      });
      return scope;
    });
    return this.view(scope, formId);
  }

  /** Saves the draft. Published versions are untouched until the draft is published. */
  async saveDraft(
    orgId: string,
    userId: string,
    formId: string,
    { draftRevision, draft: input, contactMapping: mapping }: z.infer<typeof saveFormDraft>,
  ) {
    const scope = await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'forms.manage', {
        session,
        lock: true,
      });
      const form = await this.lockForm(scope, formId, session, { draftRevision });
      if (form.status === 'archived') {
        throw archivedRefusal();
      }
      const minted = new Map<string, string>();
      const draft = resolveDraft(form.draft, input, minted);
      const contactMapping = resolveMapping(form.contactMapping, mapping, draft, minted);
      await this.formsRepository.forms(scope).updateOne(
        { _id: formId, orgId },
        {
          $set: { draft, updatedAt: new Date(), ...(contactMapping && { contactMapping }) },
          ...(!contactMapping && { $unset: { contactMapping: true as const } }),
          $inc: { draftRevision: 1, revision: 1 },
        },
        { session },
      );
      return scope;
    });
    return this.view(scope, formId);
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
    const scope = await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'forms.manage', {
        session,
        lock: true,
      });
      const form = await this.lockForm(scope, formId, session, { draftRevision });
      if (form.status === 'archived') {
        throw archivedRefusal();
      }
      const website = await this.websites.find(scope, form.websiteId, session);
      if (website?.status !== 'active') {
        throw websiteArchived();
      }
      const definition = formDefinition.safeParse(withoutRetiredPrivacy(form.draft));
      if (!definition.success) {
        throw invalidDraft('Fix the problems listed before publishing.');
      }
      if (mappingProblems(form.contactMapping ?? {}, definition.data.fields).length > 0) {
        throw invalidDraft('Fix the problems listed before publishing.');
      }
      const current = form.currentVersionId
        ? await this.formsRepository
            .formVersions(scope)
            .findOne({ _id: form.currentVersionId, orgId }, { session })
        : null;
      if (
        current &&
        isDeepStrictEqual(withoutRetiredPrivacy(current.definition), definition.data) &&
        isDeepStrictEqual(
          effectiveMapping(definition.data, current.contactMapping),
          effectiveMapping(definition.data, form.contactMapping),
        )
      ) {
        return scope;
      }
      const now = new Date();
      const version = (form.currentVersion ?? 0) + 1;
      const versionId = randomUUID();
      await this.formsRepository.formVersions(scope).insertOne(
        {
          _id: versionId,
          orgId,
          websiteId: form.websiteId,
          formId,
          version,
          definition: definition.data,
          ...(form.contactMapping && { contactMapping: form.contactMapping }),
          publishedBy: userId,
          publishedAt: now,
        },
        { session },
      );
      if (current) {
        await this.formsRepository
          .formVersions(scope)
          .updateOne({ _id: current._id, orgId }, { $set: { retiredAt: now } }, { session });
      }
      await this.formsRepository.forms(scope).updateOne(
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
      return scope;
    });
    return this.view(scope, formId);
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
      check?: (form: Form, session: ClientSession, scope: WorkspaceScope) => Promise<void>;
    },
  ) {
    const scope = await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'forms.manage', {
        session,
        lock: true,
      });
      const form = await this.lockForm(scope, formId, session);
      if (form.status === change.target) {
        return scope;
      }
      if (!change.from.includes(form.status)) {
        throw form.status === 'archived'
          ? archivedRefusal()
          : new ApiException(409, 'conflict', 'This form can’t make that change right now.');
      }
      await change.check?.(form, session, scope);
      const now = new Date();
      await this.formsRepository.forms(scope).updateOne(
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
      return scope;
    });
    return this.view(scope, formId);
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
      check: async (form, session, scope) => {
        const website = await this.websites.find(scope, form.websiteId, session);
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
    // Read only after the permission check: the target state depends on the form's history.
    const scope = await this.access.require(orgId, userId, 'forms.manage');
    const form = await this.formsRepository.forms(scope).findOne({ _id: formId });
    return this.transition(orgId, userId, formId, context, {
      action: 'form.restored',
      target: form?.currentVersionId ? 'closed' : 'draft',
      from: ['archived'],
      check: async (current, session, locked) => {
        if (Boolean(current.currentVersionId) !== Boolean(form?.currentVersionId)) {
          throw staleRefusal();
        }
        const { available } = await this.lockWebsite(locked, current.websiteId, session);
        if (available <= 0) {
          throw limitRefusal();
        }
      },
    });
  }

  /**
   * The answer to a dashboard that still offers test sending: a conflict it shows as it is. The
   * form's own page is the way to try it.
   */
  async refuseTest(orgId: string, userId: string, formId: string): Promise<never> {
    const scope = await this.access.require(orgId, userId, 'forms.manage');
    if (
      !(await this.formsRepository
        .forms(scope)
        .findOne({ _id: formId }, { projection: { _id: 1 } }))
    ) {
      throw formMissing();
    }
    throw new ApiException(
      409,
      'conflict',
      'Test responses are no longer available. Reload Nithly, then publish the form and send a response through its own page.',
    );
  }
}
