import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  collectionBlockers,
  formDefinition,
  retentionDefaults,
  type FormDefinition,
} from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import { ApiException } from '../../common/http.js';
import { countEvent } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { type Config, CONFIG } from '../../config/config.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database } from '../../database/database.js';
import { AccessService } from '../../platform/access/access.service.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { JobQueue } from '../../platform/jobs/job-queue.js';
import { tokenHash } from '../auth/auth.service.js';
import { type Form, FormsRepository, type FormVersion } from '../form-catalog/forms.repository.js';
import { collectionStateOf } from '../privacy/collection-state.js';
import { PrivacyRepository } from '../privacy/privacy.repository.js';
import { WebsitesRepository } from '../websites/websites.repository.js';
import { checkAnswers } from './answers.js';
import { type Attempt, readAttempt } from './attempt-token.js';
import {
  type AnswerValue,
  type SpamSignal,
  type Submission,
  type SubmissionSource,
  SubmissionsRepository,
} from './submissions.repository.js';

/** The job that tells the team about a new response. Its handler arrives with notifications. */
export const notifyJobType = 'submission.notify';
export const notifyJobKey = (submissionId: string) => `${notifyJobType}:${submissionId}`;
/** A test response notifies only the member who sent it. */
const notifyJob = (orgId: string, submissionId: string, testerId?: string) => ({
  key: notifyJobKey(submissionId),
  type: notifyJobType,
  orgId,
  payload: { submissionId, ...(testerId && { testerId }) },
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
  /** The client address as resolved under TRUST_PROXY. Only ever stored as a digest. */
  client: string | undefined;
  receivedAt?: Date;
};

export type TestSubmission = {
  orgId: string;
  userId: string;
  formId: string;
  /** Chosen by the dashboard once per attempt, so a retry is recognised. */
  attemptId: string;
  /** The draft revision the tester saw. A different one is refused, so tests match the preview. */
  draftRevision: number;
  answers: unknown;
  marketingConsent?: unknown;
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
};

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

const consentGiven = (value: unknown) =>
  value === true || value === 'on' || value === 'yes' || value === 'true';

/** A digest of what was submitted, so a retry with different answers is detected. */
const fingerprint = (parts: Record<string, unknown>) => {
  const answers = parts['answers'] as Record<string, AnswerValue>;
  const ordered = Object.keys(answers)
    .sort()
    .map((key) => [key, answers[key]]);
  return createHash('sha256')
    .update(JSON.stringify({ ...parts, answers: ordered }))
    .digest('hex');
};

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const days = (from: Date, count: number) => new Date(from.getTime() + count * 86_400_000);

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
    private readonly formsRepository: FormsRepository,
    private readonly websitesRepository: WebsitesRepository,
    private readonly submissionsRepository: SubmissionsRepository,
    private readonly privacyRepository: PrivacyRepository,
    private readonly workspacesRepository: WorkspacesRepository,
    private readonly db: Database,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly jobs: JobQueue,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async submitPublic(input: PublicSubmission): Promise<SubmissionOutcome> {
    const secret = this.config.FORMS_SECRET;
    if (!secret || !this.config.publicOrigin) {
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
    const form = await this.formsRepository.forms.findOne({ publicId: input.publicId });
    if (!form || form._id !== attempt.formId) {
      throw formMissing();
    }
    const version = await this.formsRepository.formVersions.findOne({
      _id: attempt.versionId,
      formId: form._id,
    });
    if (!version) {
      throw unreadable();
    }
    const accepted = this.validate(version.definition, input.answers);
    const honeypot = typeof input.honeypot === 'string' && input.honeypot.trim() !== '';
    const consent = version.definition.privacy.marketingConsent
      ? consentGiven(input.marketingConsent)
      : undefined;
    const key = tokenHash(`public:${form._id}:${attempt.nonce}`);
    const print = fingerprint({ answers: accepted.answers, honeypot, consent: consent ?? null });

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

    return this.db.transaction(async (session) => {
      const submissionId = randomUUID();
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
      await this.admitPublic(session, form, attempt, version.definition.privacy.policyUrl);
      return this.store(session, {
        submissionId,
        form,
        version,
        source: input.channel,
        environment: 'production',
        accepted,
        consent,
        signals,
        status,
        receivedAt,
      });
    });
  }

  /**
   * A test from the dashboard's preview. It answers the draft as it is now, is stored in the
   * development environment with a copy of that draft, and is never counted as a conversion.
   */
  async submitTest(input: TestSubmission): Promise<SubmissionOutcome> {
    const key = tokenHash(`test:${input.formId}:${input.userId}:${input.attemptId}`);
    return this.db.transaction(async (session) => {
      await this.access.require(input.orgId, input.userId, 'forms.manage', {
        session,
        lock: true,
      });
      const form = await this.formsRepository.forms.findOneAndUpdate(
        { _id: input.formId, orgId: input.orgId },
        { $inc: { intakeSequence: 1 } },
        { session, returnDocument: 'after' },
      );
      if (!form) {
        throw formMissing();
      }
      if (form.draftRevision !== input.draftRevision) {
        throw new ApiException(
          409,
          'stale_form',
          'This form changed since you opened it. Reload it and try again.',
        );
      }
      const draft = formDefinition.safeParse(form.draft);
      if (!draft.success) {
        throw new ApiException(422, 'validation_failed', 'Finish the form before testing it.');
      }
      const accepted = this.validate(draft.data, input.answers);
      const consent = draft.data.privacy.marketingConsent
        ? consentGiven(input.marketingConsent)
        : undefined;
      const print = fingerprint({
        answers: accepted.answers,
        consent: consent ?? null,
        draftRevision: form.draftRevision,
      });
      const submissionId = randomUUID();
      const prior = await this.claimReceipt(session, {
        key,
        formId: form._id,
        print,
        status: 'accepted',
        submissionId,
      });
      if (prior) {
        return prior;
      }
      if (form.status === 'archived') {
        throw formClosed();
      }
      const website = await this.websitesRepository.websites.findOne(
        { _id: form.websiteId, orgId: form.orgId, status: 'active' },
        { session },
      );
      if (!website) {
        throw formClosed();
      }
      return this.store(session, {
        submissionId,
        form,
        draft: { draftRevision: form.draftRevision, definition: draft.data },
        source: 'test',
        environment: 'development',
        accepted,
        consent,
        signals: [],
        status: 'accepted',
        receivedAt: new Date(),
        actorUserId: input.userId,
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
      await this.access.require(input.orgId, input.userId, 'submissions.manage', {
        session,
        lock: true,
      });
      // Written first, so two reviews of one response at once conflict and run one after another.
      const submission = await this.submissionsRepository.submissions.findOneAndUpdate(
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
      const settings = await this.privacyRepository.privacySettings.findOne(
        { orgId: input.orgId },
        { session },
      );
      const retention = { ...retentionDefaults, ...settings?.retention };
      const version = submission.versionId
        ? await this.formsRepository.formVersions.findOne(
            { _id: submission.versionId },
            { session },
          )
        : null;
      const reviewed = { reviewedAt: now, reviewedBy: actorUserId };

      if (input.status === 'spam') {
        await this.submissionsRepository.submissions.updateOne(
          { _id: submission._id },
          { $set: { status: 'spam', retainUntil: days(now, retention.spamDays), ...reviewed } },
          { session },
        );
        await this.submissionsRepository.conversions.updateOne(
          { submissionId: submission._id, status: 'counted' },
          {
            $set: { status: 'voided', voidedAt: now, voidReason: 'marked_spam', updatedAt: now },
            $push: { history: { status: 'voided', at: now, reason: 'marked_spam', actorUserId } },
          },
          { session },
        );
        await this.jobs.cancel(session, notifyJobKey(submission._id), 'marked_spam');
      } else {
        const keepDays = version?.definition.privacy.retentionDays ?? retention.acceptedDays;
        await this.submissionsRepository.submissions.updateOne(
          { _id: submission._id },
          {
            $set: {
              status: 'accepted',
              retainUntil: days(submission.receivedAt, keepDays),
              ...reviewed,
            },
          },
          { session },
        );
        if (submission.environment === 'production') {
          // One conversion per response, whatever its history: restored, or created if the
          // response was classed as spam on arrival and never had one.
          await this.submissionsRepository.conversions.updateOne(
            { submissionId: submission._id },
            {
              $set: { status: 'counted', updatedAt: now },
              $unset: { voidedAt: true, voidReason: true },
              $setOnInsert: {
                _id: randomUUID(),
                orgId: submission.orgId,
                websiteId: submission.websiteId,
                formId: submission.formId,
                type: 'form_submission',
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
        if (marketing && submission.marketingConsent === 'given') {
          await this.submissionsRepository.consentRecords.updateOne(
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
                noticeDigest: digest(version.definition.privacy.notice),
                ...(submission.email && { email: submission.email }),
                status: 'given',
                history: [{ status: 'given', at: submission.receivedAt, channel: 'form' }],
                createdAt: submission.receivedAt,
                updatedAt: now,
              },
            },
            { session, upsert: true },
          );
        }
        await this.jobs.restart(session, notifyJob(submission.orgId, submission._id));
      }

      const marked = input.status === 'spam' ? 'marked_spam' : 'marked_not_spam';
      await this.submissionsRepository.submissionEvents.insertOne(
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

  private validate(definition: FormDefinition, raw: unknown): Accepted {
    const result = checkAnswers(definition, raw);
    if (result.ok) {
      return { answers: result.answers, email: result.email };
    }
    if ('unknownFields' in result) {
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
  private async replay(key: string, print: string) {
    const receipt = await this.submissionsRepository.submissionReceipts.findOne({ _id: key });
    if (!receipt) {
      return null;
    }
    if (receipt.fingerprint !== print) {
      throw conflict();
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
      if (before.fingerprint !== print) {
        throw conflict();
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
    form: Form,
    attempt: Attempt,
    policyUrl: string | null,
  ) {
    const current = await this.formsRepository.forms.findOneAndUpdate(
      { _id: form._id, orgId: form.orgId },
      { $inc: { intakeSequence: 1 } },
      { session, returnDocument: 'after' },
    );
    if (current?.status !== 'live') {
      throw formClosed();
    }
    if (current.currentVersionId !== attempt.versionId) {
      const shown = await this.formsRepository.formVersions.findOne(
        { _id: attempt.versionId, formId: form._id },
        { session },
      );
      // A replaced version is accepted for attempts that began before it was replaced; the
      // attempt's own 24-hour lifetime bounds how long that lasts.
      if (!shown?.retiredAt || attempt.issuedAt >= shown.retiredAt) {
        throw formChanged();
      }
    }
    const website = await this.websitesRepository.websites.findOneAndUpdate(
      { _id: form.websiteId, orgId: form.orgId, status: 'active' },
      { $inc: { intakeSequence: 1 } },
      { session, returnDocument: 'after' },
    );
    if (!website) {
      throw formClosed();
    }
    // Written, not only read, so a domain released at the same moment conflicts with this.
    const verified = await this.websitesRepository.websiteDomains.findOneAndUpdate(
      { orgId: form.orgId, websiteId: form.websiteId, status: 'verified' },
      { $inc: { intakeSequence: 1 } },
      { session, returnDocument: 'after' },
    );
    if (!verified) {
      throw formClosed();
    }
    // Collection eligibility: no support hold, the agreements accepted, the privacy details and
    // retention complete (collectionBlockers). Both documents are written, so a hold placed or a
    // policy link removed at the same moment conflicts with this transaction. The public is told
    // only "closed".
    const organization = await this.workspacesRepository.organizations.findOneAndUpdate(
      { _id: form.orgId },
      { $inc: { intakeSequence: 1 } },
      { session, returnDocument: 'after' },
    );
    const privacy = await this.privacyRepository.privacySettings.findOneAndUpdate(
      { orgId: form.orgId },
      { $inc: { intakeSequence: 1 } },
      { session, returnDocument: 'after' },
    );
    const state = collectionStateOf(organization, privacy, this.config);
    if (collectionBlockers(privacy, state, policyUrl).length) {
      throw formClosed();
    }
  }

  private async store(
    session: ClientSession,
    entry: {
      submissionId: string;
      form: Form;
      version?: FormVersion;
      draft?: { draftRevision: number; definition: FormDefinition };
      source: SubmissionSource;
      environment: Submission['environment'];
      accepted: Accepted;
      consent: boolean | undefined;
      signals: SpamSignal[];
      status: Submission['status'];
      receivedAt: Date;
      actorUserId?: string;
    },
  ): Promise<SubmissionOutcome> {
    const { submissionId, form, version, draft, accepted, receivedAt, status } = entry;
    const definition = version?.definition ?? draft?.definition;
    if (!definition) {
      throw new Error('A submission needs a version or a draft.');
    }
    const settings = await this.privacyRepository.privacySettings.findOne(
      { orgId: form.orgId },
      { session },
    );
    const retention = { ...retentionDefaults, ...settings?.retention };
    let keepDays = definition.privacy.retentionDays ?? retention.acceptedDays;
    if (entry.source === 'test') {
      keepDays = retention.testDays;
    } else if (status === 'spam') {
      keepDays = retention.spamDays;
    }

    const submission: Submission = {
      _id: submissionId,
      orgId: form.orgId,
      websiteId: form.websiteId,
      formId: form._id,
      environment: entry.environment,
      source: entry.source,
      ...(version && { versionId: version._id, version: version.version }),
      ...(draft && { draftSnapshot: draft }),
      answers: accepted.answers,
      ...(accepted.email && { email: accepted.email }),
      status,
      signals: entry.signals,
      ...(entry.consent !== undefined && {
        marketingConsent: entry.consent ? ('given' as const) : ('not_given' as const),
      }),
      receivedAt,
      retainUntil: days(receivedAt, keepDays),
    };
    await this.submissionsRepository.submissions.insertOne(submission, { session });
    await this.submissionsRepository.submissionEvents.insertOne(
      {
        _id: randomUUID(),
        orgId: form.orgId,
        submissionId,
        type: 'received',
        at: receivedAt,
        ...(entry.actorUserId && { actorUserId: entry.actorUserId }),
        details: { source: entry.source, status },
      },
      { session },
    );
    if (status !== 'accepted') {
      return { submissionId, status, replayed: false };
    }

    const marketing = definition.privacy.marketingConsent;
    // Consent evidence is kept for real, accepted responses. A spam response that is later
    // marked as genuine gets its record then; a test never does.
    if (marketing && entry.consent && entry.source !== 'test') {
      await this.submissionsRepository.consentRecords.insertOne(
        {
          _id: randomUUID(),
          orgId: form.orgId,
          websiteId: form.websiteId,
          formId: form._id,
          submissionId,
          ...(version && { versionId: version._id }),
          purpose: marketing.purpose,
          wording: marketing.wording,
          wordingDigest: digest(marketing.wording),
          noticeDigest: digest(definition.privacy.notice),
          ...(accepted.email && { email: accepted.email }),
          status: 'given',
          history: [{ status: 'given', at: receivedAt, channel: 'form' }],
          createdAt: receivedAt,
          updatedAt: receivedAt,
        },
        { session },
      );
    }
    if (entry.environment === 'production') {
      await this.submissionsRepository.conversions.insertOne(
        {
          _id: randomUUID(),
          orgId: form.orgId,
          websiteId: form.websiteId,
          formId: form._id,
          submissionId,
          type: 'form_submission',
          status: 'counted',
          occurredAt: receivedAt,
          updatedAt: receivedAt,
        },
        { session },
      );
    }
    await this.jobs.enqueue(session, notifyJob(form.orgId, submissionId, entry.actorUserId));
    return { submissionId, status, replayed: false };
  }
}
