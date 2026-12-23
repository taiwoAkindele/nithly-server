import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  answerMessage,
  correctAnswer,
  deletePersonalData,
  personalDataLimit,
  type PersonalData as PersonalDataView,
  type ResponseExport,
} from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import type { z } from 'zod';
import { ApiException } from '../../common/http.js';
import { Database } from '../../database/database.js';
import { AccessService } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Erasure } from '../../platform/erasure/erasure.js';
import { Events } from '../../platform/jobs/events.js';
import { tokenHash } from '../../platform/crypto/tokens.js';
import { FormCatalog } from '../form-catalog/index.js';
import { ExportTicketsRepository } from '../responses/export-tickets.repository.js';
import { Responses } from '../responses/responses.service.js';
import { checkAnswers } from '../submissions/answers.js';
import { type Submission, SubmissionsRepository } from '../submissions/submissions.repository.js';
import { submissionAccepted } from '../submissions/index.js';
import { WebsiteCatalog } from '../websites/index.js';

const exportTicketMs = 60_000;

const responseMissing = () => new ApiException(404, 'not_found', 'Response not found.');
const tooMany = () =>
  new ApiException(
    422,
    'too_many_records',
    `This address has more than ${personalDataLimit.toLocaleString('en')} records. Contact Nithly support to handle this request.`,
  );

/**
 * Personal data requests, handled by a workspace's members on the person's behalf: find
 * someone's records by their exact email, give them a copy, correct an answer, restrict
 * processing, record a withdrawal of marketing consent, or delete their records.
 *
 * Deleting is erasure, not hiding: the response, its consent evidence, its history and its
 * pending emails go. Its conversion stays counted, so past reports don't change, with nothing
 * personal behind it. Audit events record identifiers and counts, never answers or addresses.
 * Copies already exported, sent or held in backups are outside what this can reach.
 */
@Injectable()
export class PersonalData {
  constructor(
    private readonly submissionsRepository: SubmissionsRepository,
    private readonly forms: FormCatalog,
    private readonly websites: WebsiteCatalog,
    private readonly exportTicketsRepository: ExportTicketsRepository,
    private readonly db: Database,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly events: Events,
    private readonly erasure: Erasure,
    private readonly responses: Responses,
  ) {}

  /** One person's responses in this workspace, through the workspace's email index. */
  async search(orgId: string, userId: string, email: string): Promise<PersonalDataView> {
    const scope = await this.access.require(orgId, userId, 'submissions.read');
    const filter = { email };
    const [total, submissions] = await Promise.all([
      this.submissionsRepository.submissions(scope).countDocuments(filter),
      this.submissionsRepository
        .submissions(scope)
        .find(filter, { sort: { receivedAt: -1, _id: -1 }, limit: personalDataLimit })
        .toArray(),
    ]);
    const ids = submissions.map(({ _id }) => _id);
    const [forms, consents] = await Promise.all([
      this.forms.findMany(
        scope,
        submissions.map(({ formId }) => formId),
      ),
      this.submissionsRepository
        .consentRecords(scope)
        .find({ submissionId: { $in: ids } }, { projection: { submissionId: 1, status: 1 } })
        .toArray(),
    ]);
    const websites = await this.websites.names(
      scope,
      forms.map(({ websiteId }) => websiteId),
    );
    return {
      email,
      total,
      records: submissions.map((submission) => {
        const form = forms.find(({ _id }) => _id === submission.formId);
        const websiteName = form && websites.get(form.websiteId);
        const consent = consents.find(({ submissionId }) => submissionId === submission._id);
        return {
          id: submission._id,
          form: { id: submission.formId, name: form?.name ?? 'A deleted form' },
          website: form && websiteName ? { id: form.websiteId, name: websiteName } : null,
          receivedAt: submission.receivedAt.toISOString(),
          environment: submission.environment,
          status: submission.status,
          restricted: submission.restrictedAt !== undefined,
          consent:
            consent?.status ?? (submission.marketingConsent === 'not_given' ? 'not_given' : null),
        };
      }),
    };
  }

  private async recordIds(scope: WorkspaceScope, email: string, session?: ClientSession) {
    const found = await this.submissionsRepository
      .submissions(scope)
      .find(
        { email },
        { projection: { _id: 1 }, limit: personalDataLimit + 1, ...(session && { session }) },
      )
      .toArray();
    if (found.length > personalDataLimit) {
      throw tooMany();
    }
    return found.map(({ _id }) => _id);
  }

  /** A single-use download of one person's records. The ticket keeps identifiers, not the address. */
  async createExport(orgId: string, userId: string, email: string): Promise<ResponseExport> {
    const scope = await this.access.require(orgId, userId, 'submissions.export');
    const submissionIds = await this.recordIds(scope, email);
    if (submissionIds.length === 0) {
      throw new ApiException(404, 'not_found', 'No records for that address.');
    }
    const ticket = randomBytes(32).toString('base64url');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + exportTicketMs);
    await this.exportTicketsRepository.exportTickets(scope).insertOne({
      _id: tokenHash(ticket),
      kind: 'person',
      orgId,
      userId,
      submissionIds,
      createdAt: now,
      expiresAt,
    });
    return { ticket, rows: submissionIds.length, expiresAt: expiresAt.toISOString() };
  }

  /**
   * Erases responses for good, inside the caller's transaction, through every module that keeps
   * something about them (see `Erasure`): answers, consent records, history, receipts and team
   * email delivery records go; conversions stay counted, marked as deleted; waiting work about
   * them is cancelled. Shared with the retention sweep, so expiry and a request delete the same
   * things.
   */
  erase(
    session: ClientSession,
    scope: WorkspaceScope,
    submissionIds: string[],
    now: Date,
    reason = 'response_deleted',
  ) {
    return this.erasure.eraseResponses(session, scope, submissionIds, { now, reason });
  }

  async deleteAll(
    orgId: string,
    userId: string,
    input: z.infer<typeof deletePersonalData>,
    request: string,
  ) {
    if (input.confirm !== input.email) {
      throw new ApiException(422, 'validation_failed', 'Type the address again to confirm.', {
        confirm: 'Type the address again to confirm.',
      });
    }
    return this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'submissions.delete', {
        session,
        lock: true,
      });
      const submissionIds = await this.recordIds(scope, input.email, session);
      await this.erase(session, scope, submissionIds, new Date());
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'personal_data.deleted',
        resource: { type: 'workspace', id: orgId },
        requestId: request,
        details: { responses: submissionIds.length },
      });
      return { deleted: submissionIds.length };
    });
  }

  /** Records a withdrawal of marketing consent, made through the workspace on the person's behalf. */
  private async withdraw(
    session: ClientSession,
    scope: WorkspaceScope,
    filter: { submissionId: string } | { email: string },
    channel: 'dashboard' | 'request',
    userId: string,
  ) {
    const { orgId } = scope;
    const now = new Date();
    const given = await this.submissionsRepository
      .consentRecords(scope)
      .find({ status: 'given', ...filter }, { session, limit: personalDataLimit })
      .toArray();
    for (const record of given) {
      await this.submissionsRepository.consentRecords(scope).updateOne(
        { _id: record._id, status: 'given' },
        {
          $set: { status: 'withdrawn', updatedAt: now },
          $push: { history: { status: 'withdrawn', at: now, channel, recordedBy: userId } },
        },
        { session },
      );
      await this.submissionsRepository.submissionEvents(scope).insertOne(
        {
          _id: randomUUID(),
          orgId,
          submissionId: record.submissionId,
          type: 'consent_withdrawn',
          at: now,
          actorUserId: userId,
          details: { channel },
        },
        { session },
      );
    }
    return given.length;
  }

  async withdrawAll(orgId: string, userId: string, email: string, request: string) {
    return this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'submissions.manage', {
        session,
        lock: true,
      });
      const withdrawn = await this.withdraw(session, scope, { email }, 'request', userId);
      if (withdrawn > 0) {
        await this.audit.record(session, {
          scope: 'workspace',
          orgId,
          actorUserId: userId,
          action: 'consent.withdrawn',
          resource: { type: 'workspace', id: orgId },
          requestId: request,
          details: { records: withdrawn, channel: 'request' },
        });
      }
      return { withdrawn };
    });
  }

  /** Writes the response first, so two changes to it at once run one after the other. */
  private async lockResponse(
    session: ClientSession,
    scope: WorkspaceScope,
    formId: string,
    submissionId: string,
  ) {
    const submission = await this.submissionsRepository
      .submissions(scope)
      .findOneAndUpdate(
        { _id: submissionId, formId },
        { $inc: { reviewSequence: 1 } },
        { session, returnDocument: 'after' },
      );
    if (!submission) {
      throw responseMissing();
    }
    return submission;
  }

  private async event(
    session: ClientSession,
    scope: WorkspaceScope,
    submission: Submission,
    type: 'corrected' | 'restricted' | 'unrestricted',
    userId: string,
    request: string,
    details: Record<string, string> = {},
  ) {
    const now = new Date();
    await this.submissionsRepository.submissionEvents(scope).insertOne(
      {
        _id: randomUUID(),
        orgId: submission.orgId,
        submissionId: submission._id,
        type,
        at: now,
        actorUserId: userId,
        ...(Object.keys(details).length > 0 && { details }),
      },
      { session },
    );
    await this.audit.record(session, {
      scope: 'workspace',
      orgId: submission.orgId,
      actorUserId: userId,
      action: `submission.${type}`,
      resource: { type: 'submission', id: submission._id },
      requestId: request,
      details: { formId: submission.formId, ...details },
    });
  }

  /**
   * Corrects one answer, checked against the question as the person was asked it. The response
   * keeps its version; the correction is recorded without the old value.
   */
  async correct(
    orgId: string,
    userId: string,
    formId: string,
    submissionId: string,
    input: z.infer<typeof correctAnswer>,
    request: string,
  ) {
    await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'submissions.manage', {
        session,
        lock: true,
      });
      const submission = await this.lockResponse(session, scope, formId, submissionId);
      if (submission.restrictedAt) {
        throw new ApiException(
          409,
          'response_restricted',
          'Lift the restriction to correct this response.',
        );
      }
      const version = submission.versionId
        ? await this.forms.version(scope, submission.versionId, formId, session)
        : null;
      const definition = submission.draftSnapshot?.definition ?? version?.definition;
      const field = definition?.fields.find((item) => item.id === input.fieldId);
      if (!definition || !field) {
        throw new ApiException(422, 'validation_failed', 'Choose a question from this response.', {
          fieldId: 'Choose a question from this response.',
        });
      }
      const check = checkAnswers(definition, {
        ...submission.answers,
        [field.id]: input.value,
      });
      if (!check.ok) {
        const code = 'errors' in check ? check.errors[field.id] : undefined;
        const message = code ? answerMessage(field, code) : 'Check this answer.';
        throw new ApiException(422, 'validation_failed', message, { value: message });
      }
      const next = check.answers[field.id];
      const before = submission.answers[field.id];
      if (JSON.stringify(next ?? null) === JSON.stringify(before ?? null)) {
        return;
      }
      const now = new Date();
      const isEmail = definition.emailFieldId === field.id;
      await this.submissionsRepository.submissions(scope).updateOne(
        { _id: submission._id },
        {
          ...(next === undefined
            ? { $unset: { [`answers.${field.id}`]: true, ...(isEmail && { email: true }) } }
            : {
                $set: {
                  [`answers.${field.id}`]: next,
                  ...(isEmail && check.email && { email: check.email }),
                },
              }),
          $push: {
            corrections: { $each: [{ fieldId: field.id, at: now, by: userId }], $slice: -100 },
          },
        },
        { session },
      );
      if (isEmail) {
        await this.submissionsRepository
          .consentRecords(scope)
          .updateOne(
            { submissionId: submission._id },
            check.email
              ? { $set: { email: check.email, updatedAt: now } }
              : { $unset: { email: true }, $set: { updatedAt: now } },
            { session },
          );
      }
      await this.event(session, scope, submission, 'corrected', userId, request, {
        fieldId: field.id,
      });
    });
    return this.responses.detail(orgId, userId, formId, submissionId);
  }

  /**
   * Restricts processing at the person's request, or lifts it. A restricted response is kept and
   * readable, but not exported in bulk, not emailed about and not corrected.
   */
  async restrict(
    orgId: string,
    userId: string,
    formId: string,
    submissionId: string,
    restricted: boolean,
    request: string,
  ) {
    return this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'submissions.manage', {
        session,
        lock: true,
      });
      const submission = await this.lockResponse(session, scope, formId, submissionId);
      if ((submission.restrictedAt !== undefined) === restricted) {
        return { restricted, changed: false };
      }
      await this.submissionsRepository
        .submissions(scope)
        .updateOne(
          { _id: submission._id },
          restricted
            ? { $set: { restrictedAt: new Date(), restrictedBy: userId } }
            : { $unset: { restrictedAt: true, restrictedBy: true } },
          { session },
        );
      if (restricted) {
        await this.events.retract(
          session,
          { type: submissionAccepted, subjectId: submission._id },
          'restricted',
        );
      }
      await this.event(
        session,
        scope,
        submission,
        restricted ? 'restricted' : 'unrestricted',
        userId,
        request,
      );
      return { restricted, changed: true };
    });
  }

  async withdrawConsent(
    orgId: string,
    userId: string,
    formId: string,
    submissionId: string,
    request: string,
  ) {
    return this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'submissions.manage', {
        session,
        lock: true,
      });
      const submission = await this.lockResponse(session, scope, formId, submissionId);
      const withdrawn = await this.withdraw(
        session,
        scope,
        { submissionId: submission._id },
        'dashboard',
        userId,
      );
      if (withdrawn > 0) {
        await this.audit.record(session, {
          scope: 'workspace',
          orgId,
          actorUserId: userId,
          action: 'consent.withdrawn',
          resource: { type: 'submission', id: submission._id },
          requestId: request,
          details: { records: withdrawn, channel: 'dashboard' },
        });
      }
      return { withdrawn };
    });
  }

  async deleteOne(
    orgId: string,
    userId: string,
    formId: string,
    submissionId: string,
    request: string,
  ) {
    await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'submissions.delete', {
        session,
        lock: true,
      });
      const submission = await this.lockResponse(session, scope, formId, submissionId);
      await this.erase(session, scope, [submission._id], new Date());
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'submission.deleted',
        resource: { type: 'submission', id: submission._id },
        requestId: request,
        details: { formId },
      });
    });
    return { ok: true as const };
  }
}
