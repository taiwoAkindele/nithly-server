import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  responseDepthLimit,
  responseExportRowLimit,
  responseRangeDaysLimit,
  responseSearch,
  type FormDefinition,
  type ResponseDetail,
  type ResponseExport,
  type ResponseFilter,
  type ResponsePage,
  type ResponsePageQuery,
  type ResponseRow,
  type ResponseSearchResult,
} from '@nithly/contracts';
import type { Response } from 'express';
import type { ClientSession, Filter } from 'mongodb';
import { z } from 'zod';
import { csvHeaders, csvLine, csvStart } from '../../common/csv.js';
import { ApiException, requestId } from '../../common/http.js';
import { UsersRepository } from '../../core/users.repository.js';
import { Database } from '../../database/database.js';
import { AccessService } from '../../platform/access/access.service.js';
import { crossTenant, type WorkspaceScope } from '../../platform/access/scopes.js';
import { Erasure } from '../../platform/erasure/erasure.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { tokenHash } from '../../platform/crypto/tokens.js';
import { FormCatalog } from '../form-catalog/index.js';
import { DeliveryRecords, type NotificationDelivery } from '../notifications/index.js';
import {
  type AnswerValue,
  type Submission,
  SubmissionsRepository,
} from '../submissions/submissions.repository.js';
import { WebsiteCatalog } from '../websites/index.js';
import { type ExportTicket, ExportTicketsRepository } from './export-tickets.repository.js';
import { describeError, Logger } from '../../platform/logging/logger.js';

const dayMs = 86_400_000;
const defaultRangeDays = 30;
const previewLength = 80;
const searchShown = 100;
const exportTicketMs = 60_000;
const detailDeliveries = 50;
const detailEvents = 100;

type Field = FormDefinition['fields'][number];
type Range = { from: Date; to: Date };
type Person = { id: string; name: string | null; email: string };

const formMissing = () => new ApiException(404, 'not_found', 'Form not found.');
const responseMissing = () => new ApiException(404, 'not_found', 'Response not found.');
export const downloadMissing = () =>
  new ApiException(404, 'not_found', 'This download has expired. Export the responses again.');

/** The period asked for, or the last 30 days; never longer than a year and never reversed. */
const readRange = (filter: ResponseFilter, now = new Date()): Range => {
  const to = filter.to ? new Date(filter.to) : now;
  const from = filter.from
    ? new Date(filter.from)
    : new Date(to.getTime() - defaultRangeDays * dayMs);
  if (from >= to) {
    throw new ApiException(422, 'validation_failed', 'Choose a start before the end.', {
      from: 'Choose a start before the end.',
    });
  }
  if (to.getTime() - from.getTime() > responseRangeDaysLimit * dayMs) {
    throw new ApiException(422, 'validation_failed', 'Choose a period of a year or less.', {
      from: 'Choose a period of a year or less.',
    });
  }
  return { from, to };
};

/** An answer as people read it: option labels instead of identifiers. */
export const answerText = (field: Field, value: AnswerValue | undefined): string[] => {
  if (value === undefined || value === '') {
    return [];
  }
  if ('options' in field) {
    const label = (choice: string) =>
      field.options.find((option) => option.id === choice)?.label ?? 'A removed option';
    return Array.isArray(value) ? value.map(label) : [label(String(value))];
  }
  return Array.isArray(value) ? value : [String(value)];
};

const shorten = (text: string) =>
  text.length > previewLength ? `${text.slice(0, previewLength - 1)}…` : text;

/** The form a response answered: its published version, or the draft as a test saw it. */
const definitionOf = (submission: Submission, versions: Map<string, FormDefinition>) =>
  submission.draftSnapshot?.definition ??
  (submission.versionId ? versions.get(submission.versionId) : undefined);

/** The latest emails about a response, in one word. */
const notifiedOf = (
  deliveries: Pick<NotificationDelivery, 'status'>[],
): ResponseRow['notified'] => {
  if (deliveries.length === 0) {
    return 'none';
  }
  const has = (status: NotificationDelivery['status']) =>
    deliveries.some((delivery) => delivery.status === status);
  if (has('failed') || has('uncertain')) {
    return 'problem';
  }
  if (has('pending')) {
    return 'pending';
  }
  if (has('sent')) {
    return 'sent';
  }
  return 'not_sent';
};

/** A file name with nothing in it a browser or a shell could misread. */
const fileName = (formName: string, at: Date) => {
  const slug = formName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
  return `${slug || 'form'}-responses-${at.toISOString().slice(0, 10)}.csv`;
};

type OtherTicket = Extract<ExportTicket, { kind: 'contacts' | 'campaigns' }>;
type OtherKind = OtherTicket['kind'];
type Without<Ticket> = Ticket extends ExportTicket
  ? Omit<Ticket, '_id' | 'orgId' | 'userId' | 'createdAt' | 'expiresAt'>
  : never;
export type Downloadable = Without<ExportTicket>;
export type OtherDownload<Kind extends OtherKind = OtherKind> = (
  ticket: Extract<OtherTicket, { kind: Kind }>,
  context: { userId: string; session: ClientSession; requestId: string },
) => Promise<(response: Response) => Promise<void>>;

/**
 * Reading and exporting responses. Everything is scoped to one form of one workspace, and needs
 * the permission to read responses (or to export them). Lists cover at most a year and page no
 * deeper than 10,000; an email search is exact, through an index, and its address arrives in a
 * request body. Opening a response is not audited; an export is, with its filters and row count
 * but never an answer or an address.
 */
@Injectable()
export class Responses {
  private readonly downloads: { [Kind in OtherKind]?: OtherDownload<Kind> } = {};

  constructor(
    private readonly forms: FormCatalog,
    private readonly submissionsRepository: SubmissionsRepository,
    private readonly deliveries: DeliveryRecords,
    private readonly usersRepository: UsersRepository,
    private readonly exportTicketsRepository: ExportTicketsRepository,
    private readonly websites: WebsiteCatalog,
    private readonly db: Database,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly logger: Logger,
    private readonly erasure: Erasure,
  ) {}

  private async requireForm(scope: WorkspaceScope, formId: string) {
    const form = await this.forms.find(scope, formId);
    if (!form) {
      throw formMissing();
    }
    return form;
  }

  async list(
    orgId: string,
    userId: string,
    formId: string,
    query: ResponsePageQuery,
  ): Promise<ResponsePage> {
    const scope = await this.access.require(orgId, userId, 'submissions.read');
    await this.requireForm(scope, formId);
    const range = readRange(query);
    const skip = (query.page - 1) * query.pageSize;
    if (skip >= responseDepthLimit) {
      throw new ApiException(
        422,
        'validation_failed',
        'Narrow the period to see older responses.',
        {
          page: 'Narrow the period to see older responses.',
        },
      );
    }
    const filter: Filter<Submission> = {
      orgId,
      formId,
      environment: query.environment,
      status: query.status,
      receivedAt: { $gte: range.from, $lt: range.to },
    };
    const [total, submissions] = await Promise.all([
      this.submissionsRepository.submissions(scope).countDocuments(filter),
      this.submissionsRepository
        .submissions(scope)
        .find(filter, { sort: { receivedAt: -1, _id: -1 }, skip, limit: query.pageSize })
        .toArray(),
    ]);
    return {
      items: await this.rows(scope, submissions),
      total,
      page: query.page,
      pageSize: query.pageSize,
      range: { from: range.from.toISOString(), to: range.to.toISOString() },
    };
  }

  async search(
    orgId: string,
    userId: string,
    formId: string,
    input: z.infer<typeof responseSearch>,
  ): Promise<ResponseSearchResult> {
    const scope = await this.access.require(orgId, userId, 'submissions.read');
    await this.requireForm(scope, formId);
    // The workspace's email index finds the person; the rest narrows to this form.
    const filter: Filter<Submission> = {
      orgId,
      email: input.email,
      formId,
      environment: input.environment,
      status: input.status,
    };
    const [total, submissions] = await Promise.all([
      this.submissionsRepository.submissions(scope).countDocuments(filter),
      this.submissionsRepository
        .submissions(scope)
        .find(filter, { sort: { receivedAt: -1, _id: -1 }, limit: searchShown })
        .toArray(),
    ]);
    return { items: await this.rows(scope, submissions), total };
  }

  private async rows(scope: WorkspaceScope, submissions: Submission[]): Promise<ResponseRow[]> {
    const ids = submissions.map(({ _id }) => _id);
    const versionIds = [
      ...new Set(submissions.flatMap(({ versionId }) => (versionId ? [versionId] : []))),
    ];
    const [versions, conversions, deliveries] = await Promise.all([
      this.forms.versions(scope, versionIds),
      this.submissionsRepository
        .conversions(scope)
        .find({ submissionId: { $in: ids } }, { projection: { submissionId: 1, status: 1 } })
        .toArray(),
      this.deliveries.statuses(scope, ids),
    ]);
    const definitions = new Map(versions.map((version) => [version._id, version.definition]));
    return submissions.map((submission) => {
      const definition = definitionOf(submission, definitions);
      const preview = (definition?.fields ?? [])
        .filter((field) => field.id !== definition?.emailFieldId)
        .flatMap((field) => {
          const values = answerText(field, submission.answers[field.id]);
          return values.length > 0
            ? [{ label: field.label, value: shorten(values.join(', ')) }]
            : [];
        })
        .slice(0, 2);
      const conversion = conversions.find((item) => item.submissionId === submission._id);
      return {
        id: submission._id,
        receivedAt: submission.receivedAt.toISOString(),
        source: submission.source,
        version: submission.version ?? null,
        email: submission.email ?? null,
        preview,
        status: submission.status,
        conversion: conversion?.status ?? 'none',
        notified: notifiedOf(deliveries.filter((item) => item.submissionId === submission._id)),
        restricted: submission.restrictedAt !== undefined,
      };
    });
  }

  private async people(userIds: Iterable<string>) {
    const unique = [...new Set(userIds)];
    const users = await this.usersRepository.users
      .find({ _id: { $in: unique } }, { projection: { email: 1, firstName: 1, lastName: 1 } })
      .toArray();
    return (userId: string | undefined): Person | null => {
      const user = userId ? users.find(({ _id }) => _id === userId) : undefined;
      if (!user) {
        return null;
      }
      const name = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
      return { id: user._id, name: name || null, email: user.email };
    };
  }

  async detail(
    orgId: string,
    userId: string,
    formId: string,
    submissionId: string,
  ): Promise<ResponseDetail> {
    const scope = await this.access.require(orgId, userId, 'submissions.read');
    const submission = await this.submissionsRepository.submissions(scope).findOne({
      _id: submissionId,
      orgId,
      formId,
    });
    if (!submission) {
      throw responseMissing();
    }
    const [version, conversion, consent, deliveries, events] = await Promise.all([
      submission.versionId ? this.forms.version(scope, submission.versionId, formId) : null,
      this.submissionsRepository.conversions(scope).findOne({ submissionId }),
      this.submissionsRepository.consentRecords(scope).findOne({ submissionId }),
      this.deliveries.latest(scope, submissionId, detailDeliveries),
      this.submissionsRepository
        .submissionEvents(scope)
        .find({ orgId, submissionId }, { sort: { at: 1, _id: 1 }, limit: detailEvents })
        .toArray(),
    ]);
    const definition = submission.draftSnapshot?.definition ?? version?.definition;
    const person = await this.people([
      ...(submission.reviewedBy ? [submission.reviewedBy] : []),
      ...(conversion?.history ?? []).map(({ actorUserId }) => actorUserId),
      ...deliveries.map((delivery) => delivery.userId),
      ...events.flatMap(({ actorUserId }) => (actorUserId ? [actorUserId] : [])),
      ...(submission.restrictedBy ? [submission.restrictedBy] : []),
      ...(submission.corrections ?? []).map(({ by }) => by),
    ]);
    const fields = definition?.fields ?? [];
    return {
      id: submission._id,
      formId,
      receivedAt: submission.receivedAt.toISOString(),
      environment: submission.environment,
      source: submission.source,
      version: submission.version ?? null,
      draftRevision: submission.draftSnapshot?.draftRevision ?? null,
      status: submission.status,
      signals: submission.signals,
      reviewed: submission.reviewedAt
        ? { at: submission.reviewedAt.toISOString(), by: person(submission.reviewedBy) }
        : null,
      email: submission.email ?? null,
      answers: fields.map((field) => {
        const stored = submission.answers[field.id];
        return {
          fieldId: field.id,
          label: field.label,
          type: field.type,
          values: answerText(field, stored),
          raw: stored === undefined ? [] : [stored].flat().map(String),
          required: field.required,
          options:
            'options' in field
              ? field.options.map(({ id: option, label }) => ({ id: option, label }))
              : null,
        };
      }),
      conversion: conversion
        ? {
            status: conversion.status,
            occurredAt: conversion.occurredAt.toISOString(),
            history: (conversion.history ?? []).slice(-100).map((change) => ({
              status: change.status,
              at: change.at.toISOString(),
              reason: change.reason,
              actor: person(change.actorUserId),
            })),
          }
        : null,
      marketingConsent: submission.marketingConsent ?? null,
      consent: consent
        ? {
            status: consent.status,
            purpose: consent.purpose,
            wording: consent.wording ?? '',
            history: consent.history.slice(-100).map((change) => ({
              status: change.status,
              at: change.at.toISOString(),
              // An import acts for the business, as a member does.
              channel: change.channel === 'import' ? 'dashboard' : change.channel,
            })),
          }
        : null,
      notifications: deliveries.map((delivery) => ({
        id: delivery._id,
        recipient: person(delivery.userId),
        status: delivery.status,
        test: delivery.test,
        attempts: delivery.attempts,
        reason: delivery.reason ?? null,
        at: (delivery.sentAt ?? delivery.updatedAt).toISOString(),
      })),
      events: events.map((event) => ({
        type: event.type,
        at: event.at.toISOString(),
        actor: person(event.actorUserId),
      })),
      retainUntil: submission.retainUntil.toISOString(),
      restricted: submission.restrictedAt
        ? { at: submission.restrictedAt.toISOString(), by: person(submission.restrictedBy) }
        : null,
      corrections: (submission.corrections ?? []).slice(-100).map((correction) => ({
        fieldId: correction.fieldId,
        label:
          fields.find((field) => field.id === correction.fieldId)?.label ?? 'A removed question',
        at: correction.at.toISOString(),
        by: person(correction.by),
      })),
    };
  }

  /**
   * Checks an export and hands back a single-use download for it. Only the code's digest is kept;
   * the download itself is audited when it is used.
   */
  async createExport(
    orgId: string,
    userId: string,
    formId: string,
    filter: ResponseFilter,
  ): Promise<ResponseExport> {
    const scope = await this.access.require(orgId, userId, 'submissions.export');
    await this.requireForm(scope, formId);
    const range = readRange(filter);
    const query = { environment: filter.environment, status: filter.status, ...range };
    const rows = await this.submissionsRepository
      .submissions(scope)
      .countDocuments(this.exportFilter(orgId, formId, query));
    if (rows > responseExportRowLimit) {
      throw new ApiException(
        422,
        'export_too_large',
        `This period has ${rows.toLocaleString('en')} responses. Choose a shorter period to export ${responseExportRowLimit.toLocaleString('en')} or fewer.`,
      );
    }
    return this.issueDownload(scope, userId, { formId, filter: query }, rows);
  }

  /** A single-use download, for the member who asked, for a minute. Only its digest is kept. */
  async issueDownload(
    scope: WorkspaceScope,
    userId: string,
    what: Downloadable,
    rows: number,
  ): Promise<ResponseExport> {
    const ticket = randomBytes(32).toString('base64url');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + exportTicketMs);
    await this.exportTicketsRepository.exportTickets(scope).insertOne({
      ...what,
      _id: tokenHash(ticket),
      orgId: scope.orgId,
      userId,
      createdAt: now,
      expiresAt,
    });
    return { ticket, rows, expiresAt: expiresAt.toISOString() };
  }

  /** Another module's kind of download: it checks its own permission, audits, then writes. */
  registerDownload<Kind extends OtherKind>(kind: Kind, download: OtherDownload<Kind>) {
    Object.assign(this.downloads, { [kind]: download });
  }

  private startOther<Kind extends OtherKind>(
    kind: Kind,
    ticket: Extract<OtherTicket, { kind: Kind }>,
    context: Parameters<OtherDownload<Kind>>[1],
  ) {
    const download = this.downloads[kind] as OtherDownload<Kind> | undefined;
    if (!download) {
      throw downloadMissing();
    }
    return download(ticket, context);
  }

  private exportFilter(
    orgId: string,
    formId: string,
    query: { environment: Submission['environment']; status: Submission['status'] } & Range,
  ): Filter<Submission> {
    return {
      orgId,
      formId,
      environment: query.environment,
      status: query.status,
      receivedAt: { $gte: query.from, $lt: query.to },
      // Restricted at the person's request: kept, but never exported in bulk.
      restrictedAt: { $exists: false },
    };
  }

  /**
   * Uses up a download and streams its CSV. The code works once, for the member it was made for,
   * within its minute, and only while they may still export. The export is audited as it starts.
   */
  async download(ticket: string, userId: string, response: Response) {
    const claimed = await this.db.transaction(async (session) => {
      const found = await this.exportTicketsRepository
        .exportTickets(crossTenant('export_ticket'))
        .findOneAndDelete(
          { _id: tokenHash(ticket), userId, expiresAt: { $gt: new Date() } },
          { session },
        );
      if (!found) {
        throw downloadMissing();
      }
      const context = { userId, session, requestId: requestId(response) };
      if (found.kind === 'contacts') {
        return { stream: await this.startOther(found.kind, found, context) };
      }
      if (found.kind === 'campaigns') {
        return { stream: await this.startOther(found.kind, found, context) };
      }
      const scope = await this.access.require(found.orgId, userId, 'submissions.export', {
        session,
      });
      if (found.kind === 'person') {
        return {
          person: await this.personFile(session, scope, found, userId, requestId(response)),
        };
      }
      const form = await this.forms.find(scope, found.formId, session);
      if (!form) {
        throw downloadMissing();
      }
      const filter = this.exportFilter(found.orgId, found.formId, found.filter);
      const rows = Math.min(
        await this.submissionsRepository.submissions(scope).countDocuments(filter, { session }),
        responseExportRowLimit,
      );
      await this.audit.record(session, {
        scope: 'workspace',
        orgId: found.orgId,
        actorUserId: userId,
        action: 'submissions.exported',
        resource: { type: 'form', id: found.formId },
        requestId: requestId(response),
        details: {
          environment: found.filter.environment,
          status: found.filter.status,
          days: Math.ceil((found.filter.to.getTime() - found.filter.from.getTime()) / dayMs),
          rows,
        },
      });
      return { form, filter, scope };
    });
    if ('stream' in claimed) {
      try {
        await claimed.stream(response);
      } catch (error) {
        if (!response.headersSent) {
          throw error;
        }
        this.logger.error({
          event: 'export_failed',
          requestId: requestId(response),
          ...describeError(error),
        });
        response.destroy();
      }
      return;
    }
    if ('person' in claimed) {
      response.status(200);
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.setHeader(
        'Content-Disposition',
        `attachment; filename="personal-data-${new Date().toISOString().slice(0, 10)}.json"`,
      );
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.end(JSON.stringify(claimed.person, null, 2));
      return;
    }
    await this.streamCsv(claimed.scope, claimed.form.name, claimed.filter, response);
  }

  /**
   * One person's records, as they can read them: each response with its questions and answers,
   * and the marketing consent they gave with its exact wording and history. Restricted records
   * are included: restriction never limits the person's own access.
   */
  private async personFile(
    session: ClientSession,
    scope: WorkspaceScope,
    ticket: Extract<ExportTicket, { kind: 'person' }>,
    userId: string,
    request: string,
  ) {
    const submissions = await this.submissionsRepository
      .submissions(scope)
      .find(
        { _id: { $in: ticket.submissionIds }, orgId: ticket.orgId },
        { session, sort: { receivedAt: -1, _id: -1 } },
      )
      .toArray();
    const formIds = [...new Set(submissions.map(({ formId }) => formId))];
    const versionIds = submissions.flatMap(({ versionId }) => (versionId ? [versionId] : []));
    const [forms, versions, consents] = await Promise.all([
      this.forms.findMany(scope, formIds, session),
      this.forms.versions(scope, versionIds, session),
      this.submissionsRepository
        .consentRecords(scope)
        .find({ submissionId: { $in: submissions.map(({ _id }) => _id) } }, { session })
        .toArray(),
    ]);
    const websites = await this.websites.names(
      scope,
      forms.map(({ websiteId }) => websiteId),
    );
    const definitions = new Map(versions.map((version) => [version._id, version.definition]));
    const emails = await this.erasure.emailsAbout(
      session,
      scope,
      submissions.map(({ _id }) => _id),
    );
    await this.audit.record(session, {
      scope: 'workspace',
      orgId: ticket.orgId,
      actorUserId: userId,
      action: 'personal_data.exported',
      resource: { type: 'workspace', id: ticket.orgId },
      requestId: request,
      details: { responses: submissions.length, consents: consents.length },
    });
    return {
      exportedAt: new Date().toISOString(),
      contact: ticket.contactId
        ? await this.erasure.person.copy(scope, ticket.contactId, session)
        : null,
      responses: submissions.map((submission) => {
        const form = forms.find(({ _id }) => _id === submission.formId);
        const website = form && websites.get(form.websiteId);
        const consent = consents.find(({ submissionId }) => submissionId === submission._id);
        const definition = definitionOf(submission, definitions);
        return {
          form: form?.name ?? null,
          website: website ?? null,
          receivedAt: submission.receivedAt.toISOString(),
          environment: submission.environment,
          source: submission.source,
          status: submission.status,
          restricted: submission.restrictedAt !== undefined,
          emails: emails.get(submission._id) ?? [],
          answers: (definition?.fields ?? []).map((field) => ({
            question: field.label,
            answer: answerText(field, submission.answers[field.id]),
          })),
          marketingConsent: consent
            ? {
                purpose: consent.purpose,
                wording: consent.wording ?? null,
                status: consent.status,
                history: consent.history.map((change) => ({
                  status: change.status,
                  at: change.at.toISOString(),
                  channel: change.channel,
                })),
              }
            : (submission.marketingConsent ?? null),
          keptUntil: submission.retainUntil.toISOString(),
        };
      }),
    };
  }

  /** The columns: one per question across the versions in the file, under its latest label. */
  private async columns(scope: WorkspaceScope, filter: Filter<Submission>) {
    const definitions: FormDefinition[] = [];
    const versionIds = (
      await this.submissionsRepository.submissions(scope).distinct('versionId', filter)
    ).filter((value): value is string => typeof value === 'string');
    const versions = await this.forms.versions(scope, versionIds);
    definitions.push(...versions.map(({ definition }) => definition));
    const drafts = await this.submissionsRepository
      .submissions(scope)
      .aggregate<{ _id: number; definition: FormDefinition }>([
        { $match: { ...filter, draftSnapshot: { $exists: true } } },
        { $sort: { receivedAt: -1, _id: -1 } },
        { $limit: responseExportRowLimit },
        {
          $group: {
            _id: '$draftSnapshot.draftRevision',
            definition: { $first: '$draftSnapshot.definition' },
          },
        },
        { $sort: { _id: -1 } },
      ])
      .toArray();
    definitions.unshift(...drafts.map(({ definition }) => definition));
    const columns = new Map<string, Field>();
    for (const definition of definitions) {
      for (const field of definition.fields) {
        if (!columns.has(field.id)) {
          columns.set(field.id, field);
        } else {
          // Keep the newest label and type, but learn options only older versions had.
          const known = columns.get(field.id);
          if (known && 'options' in known && 'options' in field) {
            const missing = field.options.filter(
              (option) => !known.options.some((item) => item.id === option.id),
            );
            if (missing.length > 0) {
              columns.set(field.id, { ...known, options: [...known.options, ...missing] });
            }
          }
        }
      }
    }
    return [...columns.values()];
  }

  private async streamCsv(
    scope: WorkspaceScope,
    formName: string,
    filter: Filter<Submission>,
    response: Response,
  ) {
    const fields = await this.columns(scope, filter);
    const cursor = this.submissionsRepository.submissions(scope).find(filter, {
      sort: { receivedAt: -1, _id: -1 },
      limit: responseExportRowLimit,
      projection: {
        receivedAt: 1,
        environment: 1,
        source: 1,
        status: 1,
        version: 1,
        'draftSnapshot.draftRevision': 1,
        answers: 1,
      },
    });
    csvHeaders(response, fileName(formName, new Date()));
    response.on('close', () => void cursor.close());
    try {
      let chunk = `${csvStart}${csvLine([
        'Received (UTC)',
        'Environment',
        'Status',
        'Version',
        ...fields.map((field) => field.label),
        'Source',
      ])}`;
      for await (const submission of cursor) {
        const version =
          submission.version !== undefined
            ? String(submission.version)
            : `Draft ${submission.draftSnapshot?.draftRevision ?? ''}`.trim();
        chunk += csvLine([
          submission.receivedAt.toISOString(),
          submission.environment === 'production' ? 'Production' : 'Test',
          submission.status === 'accepted' ? 'Accepted' : 'Spam',
          version,
          ...fields.map((field) => answerText(field, submission.answers[field.id]).join('; ')),
          submission.source,
        ]);
        if (chunk.length >= 64 * 1024) {
          const flushed = response.write(chunk);
          chunk = '';
          if (!flushed) {
            await new Promise<void>((resolve) => {
              response.once('drain', resolve);
              response.once('close', resolve);
            });
          }
          if (response.destroyed) {
            return;
          }
        }
      }
      response.end(chunk);
    } catch (error) {
      if (!response.headersSent) {
        throw error;
      }
      this.logger.error({
        event: 'export_failed',
        requestId: requestId(response),
        ...describeError(error),
      });
      response.destroy();
    } finally {
      await cursor.close();
    }
  }
}
