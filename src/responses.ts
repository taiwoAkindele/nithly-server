import { randomBytes } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Module,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  apiBase,
  id,
  responseDepthLimit,
  responseExportRequest,
  responseExportRowLimit,
  responsePageQuery,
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
import type { Request, Response } from 'express';
import type { ClientSession, Filter } from 'mongodb';
import { z } from 'zod';
import { AccessModule, AccessService } from './access.js';
import { AuditModule, AuditService } from './audit.js';
import { AuthModule, AuthService, tokenHash } from './auth.js';
import {
  Database,
  type AnswerValue,
  type ExportTicket,
  type NotificationDelivery,
  type Submission,
} from './database.js';
import { ApiException, requestId, Validate } from './http.js';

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
const downloadMissing = () =>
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

/**
 * A CSV cell. Every cell is quoted (RFC 4180), and one a spreadsheet would read as a formula gets
 * a leading apostrophe, headings included.
 */
export const csvCell = (value: string) => {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
};
const csvLine = (cells: string[]) => `${cells.map(csvCell).join(',')}\r\n`;

/** A file name with nothing in it a browser or a shell could misread. */
const fileName = (formName: string, at: Date) => {
  const slug = formName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
  return `${slug || 'form'}-responses-${at.toISOString().slice(0, 10)}.csv`;
};

/** Requests a browser makes on its own, before anyone clicks. They never use up a download. */
const isPrefetch = (request: Request) =>
  [request.get('sec-purpose'), request.get('purpose'), request.get('x-moz')].some((value) =>
    value?.toLowerCase().includes('prefetch'),
  );

/**
 * Reading and exporting responses. Everything is scoped to one form of one workspace, and needs
 * the permission to read responses (or to export them). Lists cover at most a year and page no
 * deeper than 10,000; an email search is exact, through an index, and its address arrives in a
 * request body. Opening a response is not audited; an export is, with its filters and row count
 * but never an answer or an address.
 */
@Injectable()
export class Responses {
  constructor(
    private readonly db: Database,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  private async requireForm(orgId: string, formId: string) {
    const form = await this.db.forms.findOne({ _id: formId, orgId });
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
    await this.access.require(orgId, userId, 'submissions.read');
    await this.requireForm(orgId, formId);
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
      this.db.submissions.countDocuments(filter),
      this.db.submissions
        .find(filter, { sort: { receivedAt: -1, _id: -1 }, skip, limit: query.pageSize })
        .toArray(),
    ]);
    return {
      items: await this.rows(submissions),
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
    await this.access.require(orgId, userId, 'submissions.read');
    await this.requireForm(orgId, formId);
    // The workspace's email index finds the person; the rest narrows to this form.
    const filter: Filter<Submission> = {
      orgId,
      email: input.email,
      formId,
      environment: input.environment,
      status: input.status,
    };
    const [total, submissions] = await Promise.all([
      this.db.submissions.countDocuments(filter),
      this.db.submissions
        .find(filter, { sort: { receivedAt: -1, _id: -1 }, limit: searchShown })
        .toArray(),
    ]);
    return { items: await this.rows(submissions), total };
  }

  private async rows(submissions: Submission[]): Promise<ResponseRow[]> {
    const ids = submissions.map(({ _id }) => _id);
    const versionIds = [
      ...new Set(submissions.flatMap(({ versionId }) => (versionId ? [versionId] : []))),
    ];
    const [versions, conversions, deliveries] = await Promise.all([
      this.db.formVersions
        .find({ _id: { $in: versionIds } }, { projection: { definition: 1 } })
        .toArray(),
      this.db.conversions
        .find({ submissionId: { $in: ids } }, { projection: { submissionId: 1, status: 1 } })
        .toArray(),
      this.db.notificationDeliveries
        .find({ submissionId: { $in: ids } }, { projection: { submissionId: 1, status: 1 } })
        .toArray(),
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
    const users = await this.db.users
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
    await this.access.require(orgId, userId, 'submissions.read');
    const submission = await this.db.submissions.findOne({ _id: submissionId, orgId, formId });
    if (!submission) {
      throw responseMissing();
    }
    const [version, conversion, consent, deliveries, events] = await Promise.all([
      submission.versionId
        ? this.db.formVersions.findOne({ _id: submission.versionId, formId })
        : null,
      this.db.conversions.findOne({ submissionId }),
      this.db.consentRecords.findOne({ submissionId }),
      this.db.notificationDeliveries
        .find({ submissionId }, { sort: { createdAt: -1, _id: 1 }, limit: detailDeliveries })
        .toArray(),
      this.db.submissionEvents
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
            wording: consent.wording,
            history: consent.history.slice(-100).map((change) => ({
              status: change.status,
              at: change.at.toISOString(),
              channel: change.channel,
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
    await this.access.require(orgId, userId, 'submissions.export');
    await this.requireForm(orgId, formId);
    const range = readRange(filter);
    const query = { environment: filter.environment, status: filter.status, ...range };
    const rows = await this.db.submissions.countDocuments(this.exportFilter(orgId, formId, query));
    if (rows > responseExportRowLimit) {
      throw new ApiException(
        422,
        'export_too_large',
        `This period has ${rows.toLocaleString('en')} responses. Choose a shorter period to export ${responseExportRowLimit.toLocaleString('en')} or fewer.`,
      );
    }
    const ticket = randomBytes(32).toString('base64url');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + exportTicketMs);
    await this.db.exportTickets.insertOne({
      _id: tokenHash(ticket),
      orgId,
      formId,
      userId,
      filter: query,
      createdAt: now,
      expiresAt,
    });
    return { url: `${apiBase}/exports/${ticket}`, rows, expiresAt: expiresAt.toISOString() };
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
      const found = await this.db.exportTickets.findOneAndDelete(
        { _id: tokenHash(ticket), userId, expiresAt: { $gt: new Date() } },
        { session },
      );
      if (!found) {
        throw downloadMissing();
      }
      await this.access.require(found.orgId, userId, 'submissions.export', { session });
      if (found.kind === 'person') {
        return { person: await this.personFile(session, found, userId, requestId(response)) };
      }
      const form = await this.db.forms.findOne(
        { _id: found.formId, orgId: found.orgId },
        { session },
      );
      if (!form) {
        throw downloadMissing();
      }
      const filter = this.exportFilter(found.orgId, found.formId, found.filter);
      const rows = Math.min(
        await this.db.submissions.countDocuments(filter, { session }),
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
      return { form, filter };
    });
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
    await this.streamCsv(claimed.form.name, claimed.filter, response);
  }

  /**
   * One person's records, as they can read them: each response with its questions and answers,
   * and the marketing consent they gave with its exact wording and history. Restricted records
   * are included: restriction never limits the person's own access.
   */
  private async personFile(
    session: ClientSession,
    ticket: Extract<ExportTicket, { kind: 'person' }>,
    userId: string,
    request: string,
  ) {
    const submissions = await this.db.submissions
      .find(
        { _id: { $in: ticket.submissionIds }, orgId: ticket.orgId },
        { session, sort: { receivedAt: -1, _id: -1 } },
      )
      .toArray();
    const formIds = [...new Set(submissions.map(({ formId }) => formId))];
    const versionIds = submissions.flatMap(({ versionId }) => (versionId ? [versionId] : []));
    const [forms, versions, consents] = await Promise.all([
      this.db.forms.find({ _id: { $in: formIds }, orgId: ticket.orgId }, { session }).toArray(),
      this.db.formVersions.find({ _id: { $in: versionIds } }, { session }).toArray(),
      this.db.consentRecords
        .find({ submissionId: { $in: submissions.map(({ _id }) => _id) } }, { session })
        .toArray(),
    ]);
    const websites = await this.db.websites
      .find({ _id: { $in: forms.map(({ websiteId }) => websiteId) } }, { session })
      .toArray();
    const definitions = new Map(versions.map((version) => [version._id, version.definition]));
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
      responses: submissions.map((submission) => {
        const form = forms.find(({ _id }) => _id === submission.formId);
        const website = websites.find(({ _id }) => _id === form?.websiteId);
        const consent = consents.find(({ submissionId }) => submissionId === submission._id);
        const definition = definitionOf(submission, definitions);
        return {
          form: form?.name ?? null,
          website: website?.name ?? null,
          receivedAt: submission.receivedAt.toISOString(),
          environment: submission.environment,
          status: submission.status,
          restricted: submission.restrictedAt !== undefined,
          answers: (definition?.fields ?? []).map((field) => ({
            question: field.label,
            answer: answerText(field, submission.answers[field.id]),
          })),
          privacyNotice: definition?.privacy.notice ?? null,
          marketingConsent: consent
            ? {
                purpose: consent.purpose,
                wording: consent.wording,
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
  private async columns(filter: Filter<Submission>) {
    const definitions: FormDefinition[] = [];
    const versionIds = (await this.db.submissions.distinct('versionId', filter)).filter(
      (value): value is string => typeof value === 'string',
    );
    const versions = await this.db.formVersions
      .find({ _id: { $in: versionIds } }, { sort: { version: -1 }, projection: { definition: 1 } })
      .toArray();
    definitions.push(...versions.map(({ definition }) => definition));
    const drafts = await this.db.submissions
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

  private async streamCsv(formName: string, filter: Filter<Submission>, response: Response) {
    const fields = await this.columns(filter);
    const cursor = this.db.submissions.find(filter, {
      sort: { receivedAt: -1, _id: -1 },
      limit: responseExportRowLimit,
      projection: {
        receivedAt: 1,
        environment: 1,
        status: 1,
        version: 1,
        'draftSnapshot.draftRevision': 1,
        answers: 1,
      },
    });
    response.status(200);
    response.setHeader('Content-Type', 'text/csv; charset=utf-8');
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="${fileName(formName, new Date())}"`,
    );
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.on('close', () => void cursor.close());
    try {
      // The byte-order mark tells spreadsheet programs the file is UTF-8.
      let chunk = `\uFEFF${csvLine([
        'Received (UTC)',
        'Environment',
        'Status',
        'Version',
        ...fields.map((field) => field.label),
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
      console.error(JSON.stringify({ event: 'export_failed', requestId: requestId(response) }));
      response.destroy();
    } finally {
      await cursor.close();
    }
  }
}

const ticketParam = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

@Controller('organizations/:orgId/forms/:formId/submissions')
class ResponsesController {
  constructor(
    private readonly responses: Responses,
    private readonly auth: AuthService,
  ) {}

  @Get()
  async list(
    @Req() request: Request,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Query(new Validate(responsePageQuery)) query: ResponsePageQuery,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.responses.list(orgId, user._id, formId, query);
  }

  @Post('search')
  @HttpCode(200)
  async search(
    @Req() request: Request,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Body(new Validate(responseSearch)) body: z.infer<typeof responseSearch>,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.responses.search(orgId, user._id, formId, body);
  }

  @Post('exports')
  async createExport(
    @Req() request: Request,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Body(new Validate(responseExportRequest)) body: ResponseFilter,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.responses.createExport(orgId, user._id, formId, body);
  }

  @Get(':submissionId')
  async detail(
    @Req() request: Request,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Param('submissionId', new Validate(id)) submissionId: string,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.responses.detail(orgId, user._id, formId, submissionId);
  }
}

@Controller('exports')
class ExportsController {
  constructor(
    private readonly responses: Responses,
    private readonly auth: AuthService,
  ) {}

  @Get(':ticket')
  async download(
    @Req() request: Request,
    @Res() response: Response,
    @Param('ticket', new Validate(ticketParam)) ticket: string,
  ) {
    if (isPrefetch(request)) {
      throw downloadMissing();
    }
    const { user } = await this.auth.requireSession(request);
    await this.responses.download(ticket, user._id, response);
  }
}

@Module({
  imports: [AuthModule, AccessModule, AuditModule],
  controllers: [ResponsesController, ExportsController],
  providers: [Responses],
  exports: [Responses],
})
export class ResponsesModule {}
