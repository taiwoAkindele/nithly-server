import { createHash, randomInt, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import { retentionDefaults, submissionAttribution, type apiSubmission } from '@nithly/contracts';
import { type ClientSession, type FindOneOptions, MongoError } from 'mongodb';
import type { z } from 'zod';
import { ApiException } from '../../common/http.js';
import { countEvent } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { type Config, CONFIG } from '../../config/config.js';
import { Database } from '../../database/database.js';
import { AccessService } from '../../platform/access/access.service.js';
import { systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Events } from '../../platform/jobs/events.js';
import { tokenHash } from '../../platform/crypto/tokens.js';
import { describeError, Logger } from '../../platform/logging/logger.js';
import {
  type Form,
  FormCatalog,
  type FormVersion,
  withoutRetiredPrivacy,
} from '../form-catalog/index.js';
import { CollectionGate } from '../privacy/index.js';
import { WebsiteCatalog } from '../websites/index.js';
import { ApiKeyRecords, type ApiKeyPrincipal } from '../api-keys/index.js';
import {
  type Attribution,
  AttributionResolver,
  type ResolvedAttribution,
  VisitOutcomes,
} from '../analytics/index.js';
import { checkAnswers, checkApiAnswers, type AnswerCheck } from './answers.js';
import { type Attempt, readAttempt } from './attempt-token.js';
import {
  type AnswerValue,
  erasedFingerprint,
  type SpamSignal,
  type Submission,
  type ConversionSource,
  type SubmissionSource,
  SubmissionsRepository,
} from './submissions.repository.js';

/**
 * A response was accepted and counts: published as it is stored, retracted if it is marked spam,
 * restricted or erased, published again if it is marked genuine. Subscribers (team notifications,
 * for now) each do their own work in their own job.
 */
export const submissionAccepted = 'submission.accepted';
const acceptedEvent = (submissionId: string) => ({
  type: submissionAccepted,
  subjectId: submissionId,
  payload: { submissionId },
});

/**
 * Something about a stored response changed: it arrived, was reviewed, corrected, restricted or
 * released, or its consent was withdrawn. It says only which response. Subscribers read the
 * response as it is when they run, so repeated, late or reordered events all end the same way.
 * Every change raises the response's `reviewSequence`, which makes each event its own.
 */
export const submissionChanged = 'submission.changed';
export const changedEvent = ({
  _id: submissionId,
  reviewSequence = 0,
}: Pick<Submission, '_id' | 'reviewSequence'>) => ({
  type: submissionChanged,
  subjectId: `${submissionId}:${reviewSequence}`,
  payload: { submissionId },
});

/** Faster than a person can read and fill in a form. A weak signal on its own. */
export const tooFastMs = 3_000;
const burstWindowMs = 10 * 60_000;
/** More than this many attempts on one form from one client in the window is a burst. */
const burstThreshold = 5;
/** More than this many is refused outright. */
const clientLimit = 20;

/**
 * Classification policy. A strong signal (the hidden honeypot field was filled) marks a
 * submission as spam. Weak signals (finished very fast, or one client sending a burst) are
 * recorded, and only two or more of them together mark it as spam: people who type fast, use
 * autofill or share an office network must not lose their submissions.
 */
export const classify = (signals: readonly SpamSignal[]): Submission['status'] => {
  if (signals.includes('honeypot')) {
    return 'spam';
  }
  return signals.length >= 2 ? 'spam' : 'accepted';
};

export type PublicSubmission = {
  channel: Extract<SubmissionSource, 'hosted' | 'embed'>;
  publicId: string;
  token: unknown;
  answers: unknown;
  /** The hidden field people never see. Anything in it is a strong spam signal. */
  honeypot?: unknown;
  /** The value of the marketing consent box, if the form shows one. */
  marketingConsent?: unknown;
  /** The value of the box that asks for a confirmation by email, if the form shows one. */
  confirmationEmail?: unknown;
  /** The client address as resolved under TRUST_PROXY. Only ever stored as a digest. */
  client: string | undefined;
  /**
   * Attribution, optional and untrusted: the reference the website's page gave the form as it was
   * sent. Only an embedded form can ask for one, so it is ignored from a form on its own page.
   */
  session?: unknown;
  receivedAt?: Date;
};

export type Review = {
  orgId: string;
  userId: string;
  formId: string;
  submissionId: string;
  /** What the member says it is. */
  status: Submission['status'];
  requestId: string;
};

export type ReviewOutcome = {
  submissionId: string;
  status: Submission['status'];
  /** False when it already had that status. */
  changed: boolean;
};

export type SubmissionOutcome = {
  submissionId: string;
  status: Submission['status'];
  /** True when this was a retry of an attempt that was already handled. */
  replayed: boolean;
  /** An API submission's attribution was malformed, or came without a visit to rely on. */
  attributionIgnored?: boolean;
};

/** Linking a response to its visit failed, which ended the transaction the response was in. */
class VisitLinkFailed extends Error {
  constructor(options: ErrorOptions) {
    super('The visit couldn’t be updated.', options);
    this.name = 'VisitLinkFailed';
  }
}
/** Tries to store a response with its visit before it is stored without one. */
const visitTries = 2;
/**
 * Responses sent in one visit at the same moment conflict over it, and running again settles
 * that. Only for so long, though: someone is waiting for the answer to their form.
 */
const visitConflictMs = 3_000;
/** Finding out whether a response was stored after all takes no longer than this. */
const settledTimeoutMs = 5_000;
const isConflict = (error: unknown) =>
  error instanceof MongoError && error.hasErrorLabel('TransientTransactionError');

const formClosed = () =>
  new ApiException(409, 'form_closed', 'This form isn’t accepting responses right now.');
const formChanged = () =>
  new ApiException(409, 'form_changed', 'This form has changed. Reload the page and try again.');
const unreadable = () =>
  new ApiException(
    400,
    'bad_request',
    'This form couldn’t be read. Reload the page and try again.',
  );
const formMissing = () => new ApiException(404, 'not_found', 'Form not found.');
const conflict = () =>
  new ApiException(
    409,
    'submission_conflict',
    'This response was already sent with different answers. Reload the page to send another.',
  );
const apiConflict = () =>
  new ApiException(
    409,
    'idempotency_conflict',
    'This idempotency key was already used with a different request.',
  );
const apiFormChanged = () =>
  new ApiException(
    409,
    'form_changed',
    'This form changed. Check the published fields and consent wording and try again.',
  );

/** Recorded when nothing says where a submission came from, so reports can say "no source". */
const noAttribution: Attribution = { first: null, converting: null };

const ticked = (value: unknown) =>
  value === true || value === 'on' || value === 'yes' || value === 'true';

/** A digest of what was submitted, so a retry with different answers is detected. */
const fingerprint = (parts: { answers: Record<string, unknown>; [key: string]: unknown }) => {
  const { answers } = parts;
  const ordered = Object.keys(answers)
    .sort()
    .map((key) => [key, answers[key]]);
  return createHash('sha256')
    .update(JSON.stringify({ ...parts, answers: ordered }))
    .digest('hex');
};

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const days = (from: Date, count: number) => new Date(from.getTime() + count * 86_400_000);
/** Keep receipt fingerprints shallow even when an invalid answer contains nested JSON. */
const apiFingerprintAnswers = (answers: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(answers).map(([key, value]) => [
      key,
      value !== null && typeof value === 'object'
        ? Array.isArray(value)
          ? value.map((item: unknown) => (typeof item === 'string' ? item : {}))
          : {}
        : value,
    ]),
  );

type Accepted = { answers: Record<string, AnswerValue>; email: string | undefined };

/**
 * The one way a submission enters the system, whatever page it came from: resolve the form and
 * version, check eligibility, validate, deduplicate, classify, then store the submission with its
 * conversion, consent evidence, event and jobs in one transaction. Success is reported only after
 * that transaction commits.
 *
 * Retries: a retry of an attempt that already committed gets the original outcome, even if the
 * form has since closed, changed or been archived, or its website archived: the person did send
 * it while it was open. A retry with different answers is refused. An attempt that was refused
 * (closed form, invalid answers) leaves no receipt, so it can be sent again once fixed.
 */
@Injectable()
export class SubmissionService {
  constructor(
    private readonly rateLimitsRepository: RateLimitsRepository,
    private readonly forms: FormCatalog,
    private readonly websites: WebsiteCatalog,
    private readonly apiKeys: ApiKeyRecords,
    private readonly submissionsRepository: SubmissionsRepository,
    private readonly collection: CollectionGate,
    private readonly db: Database,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly events: Events,
    private readonly attribution: AttributionResolver,
    private readonly visits: VisitOutcomes,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /**
   * Runs an intake transaction to a certain end. Analytics can't stop a response: MongoDB ends a
   * transaction whose command fails, so one that couldn't update the visit runs again from the
   * start, and in the end without it. And whatever else goes wrong, it may have been stored all
   * the same (a commit whose answer was lost): the receipt says so, and then that is the outcome.
   */
  private async intake(
    attempt: {
      key: string;
      print: string;
      submissionId: string;
      resolved: ResolvedAttribution | null;
      conflict?: () => ApiException;
    },
    run: (session: ClientSession, from: ResolvedAttribution | null) => Promise<SubmissionOutcome>,
  ): Promise<SubmissionOutcome> {
    const { key, print, submissionId, resolved } = attempt;
    const conflictsUntil = performance.now() + visitConflictMs;
    let failures = 0;
    for (let tries = 1; ; tries += 1) {
      const from = failures >= visitTries ? null : resolved;
      try {
        return await this.db.transaction((session) => run(session, from));
      } catch (error) {
        if (error instanceof VisitLinkFailed) {
          if (isConflict(error.cause) && performance.now() < conflictsUntil) {
            // Not all at the same moment again.
            await sleep(randomInt(5, 10 + Math.min(tries, 10) * 10));
            continue;
          }
          failures = isConflict(error.cause) ? visitTries : failures + 1;
          this.logger.warn({
            event: 'attribution_failed',
            attempt: tries,
            ...describeError(error.cause),
          });
          continue;
        }
        if (error instanceof ApiException) {
          throw error;
        }
        const settled = this.replay(key, print, attempt.conflict, {
          // Unlike a majority read, this one waits for a commit that is still being confirmed.
          readConcern: 'linearizable',
          maxTimeMS: settledTimeoutMs,
        });
        const prior = await settled.catch((failure: unknown) => {
          if (failure instanceof ApiException) {
            throw failure;
          }
          // The database doesn't answer. Sending the same request again finds out.
          return null;
        });
        if (prior) {
          return { ...prior, replayed: prior.submissionId !== submissionId };
        }
        throw error;
      }
    }
  }

  async submitApi(
    apiKey: ApiKeyPrincipal,
    publicId: string,
    idempotencyKey: string,
    input: z.infer<typeof apiSubmission>,
  ): Promise<SubmissionOutcome> {
    if (!/^[A-Za-z0-9_-]{22}$/u.test(publicId)) {
      throw formMissing();
    }
    const scope = systemScope(apiKey.orgId, 'api_key');
    const form = await this.forms.findForApiIntake(scope, apiKey.websiteId, publicId);
    if (!form?.currentVersionId) {
      throw formMissing();
    }

    const environment = 'production';
    const receivedAt = new Date();
    const submissionId = randomUUID();
    const key = tokenHash(`api:${apiKey.websiteId}:${environment}:${form._id}:${idempotencyKey}`);
    const print = fingerprint({
      answers: apiFingerprintAnswers(input.answers),
      consent: input.marketingConsent === undefined ? null : input.marketingConsent === true,
      consentVersion: input.consentVersion ?? null,
      ...(input.confirmationEmail && { confirmation: true }),
      environment,
    });
    // Optional: a malformed value is dropped, never refused, and resolved before the transaction.
    const requested = submissionAttribution.safeParse(input.attribution ?? {});
    const attribution = requested.success
      ? await this.attribution.resolve(scope, {
          websiteId: form.websiteId,
          environment,
          session: requested.data.session,
          sessionProvenance: 'reported',
          now: receivedAt,
        })
      : null;
    // How the visitor arrived counts only as part of a visit they agreed to have measured.
    const attributionIgnored =
      input.attribution !== undefined &&
      (!requested.success || (requested.data.context !== undefined && !attribution));
    const outcome = await this.intake(
      { key, print, submissionId, resolved: attribution, conflict: apiConflict },
      async (session, resolved) => {
        if (!(await this.apiKeys.isActive(scope, apiKey, session))) {
          throw formClosed();
        }
        // A committed receipt is valid even if the form was republished after it was accepted.
        const prior = await this.claimReceipt(session, {
          key,
          formId: form._id,
          print,
          status: 'accepted',
          submissionId,
          conflict: apiConflict,
        });
        if (prior) {
          return prior;
        }
        const version = await this.admitApi(scope, form, session);
        const definition = withoutRetiredPrivacy(version.definition);
        const marketing = definition.privacy.marketingConsent;
        if (
          !marketing &&
          (input.marketingConsent !== undefined || input.consentVersion !== undefined)
        ) {
          throw new ApiException(
            422,
            'consent_not_offered',
            'This form does not offer marketing consent.',
          );
        }
        const consent = marketing ? input.marketingConsent === true : undefined;
        if (consent && input.consentVersion === undefined) {
          throw new ApiException(
            422,
            'validation_failed',
            'Supply the published form version for marketing consent.',
            {
              consentVersion: 'Enter the published version whose wording was shown.',
            },
          );
        }
        if (consent && input.consentVersion !== version.version) {
          throw apiFormChanged();
        }
        const accepted = this.validate(checkApiAnswers(definition, input.answers), 'api');
        return this.store(session, scope, {
          submissionId,
          form,
          version,
          source: 'api',
          accepted,
          consent,
          confirmation: input.confirmationEmail === true,
          signals: [],
          status: 'accepted',
          receivedAt,
          apiKeyId: apiKey.keyId,
          resolved,
        });
      },
    );
    await this.apiKeys.markUsed(scope, apiKey, receivedAt);
    return attributionIgnored ? { ...outcome, attributionIgnored } : outcome;
  }

  private async admitApi(scope: WorkspaceScope, form: Form, session: ClientSession) {
    const current = await this.forms.lockIntake(scope, form._id, session);
    if (current?.status !== 'live') {
      throw formClosed();
    }
    if (current.currentVersionId !== form.currentVersionId || !current.currentVersionId) {
      throw apiFormChanged();
    }
    const version = await this.forms.version(scope, current.currentVersionId, form._id, session);
    if (!version) {
      throw formClosed();
    }
    if (
      !(await this.websites.admitIntake(scope, form.websiteId, session)) ||
      !(await this.collection.admitIntake(scope, session))
    ) {
      throw formClosed();
    }
    return version;
  }

  async submitPublic(input: PublicSubmission): Promise<SubmissionOutcome> {
    const secret = this.config.surfaces.formsSecret;
    if (!secret || !this.config.surfaces.public) {
      throw formMissing();
    }
    const receivedAt = input.receivedAt ?? new Date();
    const check = readAttempt(secret, input.token, receivedAt);
    if (!check.ok) {
      throw check.reason === 'expired'
        ? new ApiException(
            409,
            'attempt_expired',
            'This page has been open too long. Reload it and try again.',
          )
        : unreadable();
    }
    const { attempt } = check;
    // The form's own workspace is the scope for everything after this: never the request's.
    const published = await this.forms.findPublished(input.publicId);
    if (!published || published.form._id !== attempt.formId) {
      throw formMissing();
    }
    const { form, scope } = published;
    const version = await this.forms.version(scope, attempt.versionId, form._id);
    if (!version) {
      throw unreadable();
    }
    const accepted = this.validate(checkAnswers(version.definition, input.answers));
    const honeypot = typeof input.honeypot === 'string' && input.honeypot.trim() !== '';
    const consent = version.definition.privacy.marketingConsent
      ? ticked(input.marketingConsent)
      : undefined;
    const confirmation = ticked(input.confirmationEmail);
    const key = tokenHash(`public:${form._id}:${attempt.nonce}`);
    const print = fingerprint({
      answers: accepted.answers,
      honeypot,
      consent: consent ?? null,
      // Only when it is asked for: a retry that began on an earlier server still matches.
      ...(confirmation && { confirmation }),
    });

    const replay = await this.replay(key, print);
    if (replay) {
      return replay;
    }

    const attempts = await countEvent(
      this.rateLimitsRepository,
      'form-submit:client',
      `${form._id}:${input.client ?? 'unknown'}`,
      burstWindowMs,
    );
    if (attempts === null || attempts > clientLimit) {
      throw new ApiException(
        429,
        'rate_limited',
        'Too many responses from this device. Wait a few minutes and try again.',
      );
    }
    const signals: SpamSignal[] = [
      ...(honeypot ? (['honeypot'] as const) : []),
      ...(receivedAt.getTime() - attempt.issuedAt.getTime() < tooFastMs
        ? (['too_fast'] as const)
        : []),
      ...(attempts > burstThreshold ? (['burst'] as const) : []),
    ];
    const status = classify(signals);
    // Optional, and before the transaction.
    const attribution = await this.attribution.resolve(scope, {
      websiteId: form.websiteId,
      environment: 'production',
      session: input.channel === 'embed' ? input.session : undefined,
      sessionProvenance: 'observed',
      now: receivedAt,
    });

    const submissionId = randomUUID();
    const once = { key, print, submissionId, resolved: attribution };
    return this.intake(once, async (session, resolved) => {
      const prior = await this.claimReceipt(session, {
        key,
        formId: form._id,
        print,
        status,
        submissionId,
      });
      if (prior) {
        return prior;
      }
      await this.admitPublic(session, scope, form, attempt);
      return this.store(session, scope, {
        submissionId,
        form,
        version,
        source: input.channel,
        accepted,
        consent,
        confirmation,
        signals,
        status,
        receivedAt,
        resolved,
      });
    });
  }

  /**
   * A member corrects the classification of a real response. Marked spam: its conversion is
   * voided, its pending notification cancelled, and it is kept only for the spam period. Marked
   * not spam: it is kept as an accepted response again (counted from when it arrived), its one
   * conversion is restored or created, its consent evidence is created if consent was given, and
   * the team is notified unless they already were. Repeating a review changes nothing.
   */
  async review(input: Review): Promise<ReviewOutcome> {
    return this.db.transaction(async (session) => {
      const scope = await this.access.require(input.orgId, input.userId, 'submissions.manage', {
        session,
        lock: true,
      });
      // Written first, so two reviews of one response at once conflict and run one after another.
      const submission = await this.submissionsRepository.submissions(scope).findOneAndUpdate(
        {
          _id: input.submissionId,
          orgId: input.orgId,
          formId: input.formId,
          source: { $ne: 'test' },
        },
        { $inc: { reviewSequence: 1 } },
        { session, returnDocument: 'after' },
      );
      if (!submission) {
        throw new ApiException(404, 'not_found', 'Response not found.');
      }
      const unchanged = { submissionId: submission._id, status: input.status, changed: false };
      if (submission.status === input.status) {
        return unchanged;
      }
      const now = new Date();
      const actorUserId = input.userId;
      const settings = await this.collection.settings(scope, session);
      const retention = { ...retentionDefaults, ...settings?.retention };
      const version = submission.versionId
        ? await this.forms.version(scope, submission.versionId, undefined, session)
        : null;
      const reviewed = { reviewedAt: now, reviewedBy: actorUserId };
      // The visit it was sent in converted, or didn't, together with the conversion itself.
      const accepted = input.status === 'accepted';
      const linked = await this.visits.settle(scope, submission._id, accepted, session);
      const visitOutcome = linked
        ? { visitOutcome: accepted ? ('counted' as const) : ('uncounted' as const) }
        : submission.visitLinked && { visitOutcome: 'none' as const };

      if (input.status === 'spam') {
        const retainUntil =
          submission.environment === 'development'
            ? submission.retainUntil
            : days(now, retention.spamDays);
        await this.submissionsRepository
          .submissions(scope)
          .updateOne(
            { _id: submission._id },
            { $set: { status: 'spam', retainUntil, ...reviewed } },
            { session },
          );
        await this.submissionsRepository.conversions(scope).updateOne(
          { submissionId: submission._id, status: 'counted' },
          {
            $set: {
              status: 'voided',
              voidedAt: now,
              voidReason: 'marked_spam',
              updatedAt: now,
              ...visitOutcome,
            },
            $push: { history: { status: 'voided', at: now, reason: 'marked_spam', actorUserId } },
          },
          { session },
        );
        await this.events.retract(session, acceptedEvent(submission._id), 'marked_spam');
      } else {
        const retainUntil =
          submission.environment === 'development'
            ? submission.retainUntil
            : days(
                submission.receivedAt,
                version?.definition.privacy.retentionDays ?? retention.acceptedDays,
              );
        await this.submissionsRepository.submissions(scope).updateOne(
          { _id: submission._id },
          {
            $set: {
              status: 'accepted',
              retainUntil,
              ...reviewed,
            },
          },
          { session },
        );
        if (submission.environment === 'production') {
          // One conversion per response, whatever its history: restored, or created if the
          // response was classed as spam on arrival and never had one.
          await this.submissionsRepository.conversions(scope).updateOne(
            { submissionId: submission._id },
            {
              $set: { status: 'counted', updatedAt: now, ...visitOutcome },
              $unset: { voidedAt: true, voidReason: true },
              $setOnInsert: {
                _id: randomUUID(),
                orgId: submission.orgId,
                websiteId: submission.websiteId,
                formId: submission.formId,
                type: 'form_submission',
                ...(submission.source !== 'test' && { source: submission.source }),
                ...(submission.attribution && { attribution: submission.attribution }),
                occurredAt: submission.receivedAt,
              },
              $push: {
                history: { status: 'counted', at: now, reason: 'marked_not_spam', actorUserId },
              },
            },
            { session, upsert: true },
          );
        }
        const marketing = version?.definition.privacy.marketingConsent;
        if (
          marketing &&
          submission.environment === 'production' &&
          submission.marketingConsent === 'given'
        ) {
          await this.submissionsRepository.consentRecords(scope).updateOne(
            { submissionId: submission._id },
            {
              $setOnInsert: {
                _id: randomUUID(),
                orgId: submission.orgId,
                websiteId: submission.websiteId,
                formId: submission.formId,
                ...(version && { versionId: version._id }),
                purpose: marketing.purpose,
                wording: marketing.wording,
                wordingDigest: digest(marketing.wording),
                ...(submission.email && { email: submission.email }),
                status: 'given',
                history: [
                  {
                    status: 'given',
                    at: submission.receivedAt,
                    channel: submission.source === 'api' ? 'api' : 'form',
                  },
                ],
                createdAt: submission.receivedAt,
                updatedAt: now,
              },
            },
            { session, upsert: true },
          );
        }
        await this.events.republish(session, scope, acceptedEvent(submission._id));
      }
      await this.events.publish(session, scope, changedEvent(submission));

      const marked = input.status === 'spam' ? 'marked_spam' : 'marked_not_spam';
      await this.submissionsRepository.submissionEvents(scope).insertOne(
        {
          _id: randomUUID(),
          orgId: submission.orgId,
          submissionId: submission._id,
          type: marked,
          at: now,
          actorUserId,
        },
        { session },
      );
      await this.audit.record(session, {
        scope: 'workspace',
        orgId: submission.orgId,
        actorUserId,
        action: `submission.${marked}`,
        resource: { type: 'submission', id: submission._id },
        requestId: input.requestId,
        details: { formId: submission.formId },
      });
      return { ...unchanged, changed: true };
    });
  }

  private validate(result: AnswerCheck, source?: 'api'): Accepted {
    if (result.ok) {
      return { answers: result.answers, email: result.email };
    }
    if ('unknownFields' in result) {
      if (source === 'api') {
        throw new ApiException(
          422,
          'unknown_fields',
          'Use a published field key or ID once per field.',
        );
      }
      throw unreadable();
    }
    throw new ApiException(
      422,
      'validation_failed',
      'Check your answers and try again.',
      result.errors,
    );
  }

  /** The outcome of an attempt already handled, or null. A different payload is a conflict. */
  private async replay(
    key: string,
    print: string,
    onConflict = conflict,
    options: FindOneOptions = { readConcern: 'majority' },
  ) {
    const receipt = await this.submissionsRepository.submissionReceipts.findOne(
      { _id: key },
      options,
    );
    if (!receipt) {
      return null;
    }
    if (receipt.fingerprint !== print && receipt.fingerprint !== erasedFingerprint) {
      throw onConflict();
    }
    return { submissionId: receipt.submissionId, status: receipt.status, replayed: true };
  }

  /**
   * Inserts the receipt for this attempt, or returns the earlier outcome. Two concurrent retries
   * of one attempt write the same document, so one transaction conflicts, is retried by the
   * driver, and finds the other's receipt.
   */
  private async claimReceipt(
    session: ClientSession,
    receipt: {
      key: string;
      formId: string;
      print: string;
      status: Submission['status'];
      submissionId: string;
      conflict?: () => ApiException;
    },
  ) {
    const { key, formId, print, status, submissionId } = receipt;
    const now = new Date();
    const before = await this.submissionsRepository.submissionReceipts.findOneAndUpdate(
      { _id: key },
      {
        $setOnInsert: {
          formId,
          fingerprint: print,
          submissionId,
          status,
          createdAt: now,
          expiresAt: days(now, retentionDefaults.receiptDays),
        },
      },
      { session, upsert: true, returnDocument: 'before' },
    );
    if (before) {
      if (before.fingerprint !== print && before.fingerprint !== erasedFingerprint) {
        throw (receipt.conflict ?? conflict)();
      }
      return { submissionId: before.submissionId, status: before.status, replayed: true };
    }
    return null;
  }

  /**
   * Re-checks, inside the transaction, everything that lets a public submission in. Each check
   * writes the document it depends on, so a concurrent close, publish, archive, domain release or
   * verification change conflicts with this transaction instead of slipping past it.
   */
  private async admitPublic(
    session: ClientSession,
    scope: WorkspaceScope,
    form: Form,
    attempt: Attempt,
  ) {
    const current = await this.forms.lockIntake(scope, form._id, session);
    if (current?.status !== 'live') {
      throw formClosed();
    }
    if (current.currentVersionId !== attempt.versionId) {
      const shown = await this.forms.version(scope, attempt.versionId, form._id, session);
      // A replaced version is accepted for attempts that began before it was replaced; the
      // attempt's own 24-hour lifetime bounds how long that lasts.
      if (!shown?.retiredAt || attempt.issuedAt >= shown.retiredAt) {
        throw formChanged();
      }
    }
    // The website is active with a verified domain; both are written, so a concurrent archive
    // or domain release conflicts with this transaction.
    if (!(await this.websites.admitIntake(scope, form.websiteId, session))) {
      throw formClosed();
    }
    // Collection eligibility: no support hold, the agreements accepted and retention confirmed
    // (collectionBlockers), written likewise. The public is told only "closed".
    if (!(await this.collection.admitIntake(scope, session))) {
      throw formClosed();
    }
  }

  private async store(
    session: ClientSession,
    scope: WorkspaceScope,
    entry: {
      submissionId: string;
      form: Form;
      version: FormVersion;
      source: ConversionSource;
      accepted: Accepted;
      consent: boolean | undefined;
      confirmation: boolean;
      signals: SpamSignal[];
      status: Submission['status'];
      receivedAt: Date;
      apiKeyId?: string;
      /**
       * Where it came from: only channels, tags and pages are stored with it. Which visit it was
       * sent in, if any, is kept apart, by analytics.
       */
      resolved: ResolvedAttribution | null;
    },
  ): Promise<SubmissionOutcome> {
    const { submissionId, form, version, accepted, receivedAt, status, resolved } = entry;
    const { definition } = version;
    const settings = await this.collection.settings(scope, session);
    const retention = { ...retentionDefaults, ...settings?.retention };
    const keepDays =
      status === 'spam'
        ? retention.spamDays
        : (definition.privacy.retentionDays ?? retention.acceptedDays);

    // Spam is linked too, without counting, in case a member finds it genuine.
    const visitLinked = resolved
      ? await this.visits
          .record(
            scope,
            {
              submissionId,
              visitId: resolved.visitId,
              once: resolved.once,
              counted: status === 'accepted',
            },
            session,
          )
          .catch((error: unknown) => {
            throw new VisitLinkFailed({ cause: error });
          })
      : false;
    // Only a visit that still stands as the response is stored says where it came from.
    const attribution = (visitLinked && resolved?.attribution) || noAttribution;
    const submission: Submission = {
      _id: submissionId,
      orgId: form.orgId,
      websiteId: form.websiteId,
      formId: form._id,
      environment: 'production',
      source: entry.source,
      versionId: version._id,
      version: version.version,
      answers: accepted.answers,
      ...(accepted.email && { email: accepted.email }),
      status,
      signals: entry.signals,
      ...(entry.consent !== undefined && {
        marketingConsent: entry.consent ? ('given' as const) : ('not_given' as const),
      }),
      ...(entry.confirmation && { confirmationRequested: true as const }),
      attribution,
      ...(visitLinked && { visitLinked }),
      receivedAt,
      retainUntil: days(receivedAt, keepDays),
    };
    await this.submissionsRepository.submissions(scope).insertOne(submission, { session });
    await this.submissionsRepository.submissionEvents(scope).insertOne(
      {
        _id: randomUUID(),
        orgId: form.orgId,
        submissionId,
        type: 'received',
        at: receivedAt,
        details: {
          source: entry.source,
          status,
          ...(entry.apiKeyId && { apiKeyId: entry.apiKeyId }),
        },
      },
      { session },
    );
    if (status !== 'accepted') {
      return { submissionId, status, replayed: false };
    }

    const marketing = definition.privacy.marketingConsent;
    // Consent evidence is kept for accepted responses. A spam response that is later marked as
    // genuine gets its record then.
    if (marketing && entry.consent) {
      await this.submissionsRepository.consentRecords(scope).insertOne(
        {
          _id: randomUUID(),
          orgId: form.orgId,
          websiteId: form.websiteId,
          formId: form._id,
          submissionId,
          versionId: version._id,
          purpose: marketing.purpose,
          wording: marketing.wording,
          wordingDigest: digest(marketing.wording),
          ...(accepted.email && { email: accepted.email }),
          status: 'given',
          history: [
            { status: 'given', at: receivedAt, channel: entry.source === 'api' ? 'api' : 'form' },
          ],
          createdAt: receivedAt,
          updatedAt: receivedAt,
        },
        { session },
      );
    }
    await this.submissionsRepository.conversions(scope).insertOne(
      {
        _id: randomUUID(),
        orgId: form.orgId,
        websiteId: form.websiteId,
        formId: form._id,
        submissionId,
        type: 'form_submission',
        source: entry.source,
        attribution,
        ...(visitLinked && { visitOutcome: 'counted' as const }),
        status: 'counted',
        occurredAt: receivedAt,
        updatedAt: receivedAt,
      },
      { session },
    );
    await this.events.publish(session, scope, acceptedEvent(submissionId));
    await this.events.publish(session, scope, changedEvent(submission));
    return { submissionId, status, replayed: false };
  }
}
