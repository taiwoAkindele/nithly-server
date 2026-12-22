import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Param,
  Post,
  Put,
  Req,
  Res,
  type OnModuleInit,
} from '@nestjs/common';
import {
  id,
  setFormNotifications,
  type FormNotifications,
  type ReviewResult,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { AccessModule, AccessService, allows } from './access.js';
import { AuditModule, AuditService } from './audit.js';
import { AuthModule, AuthService, tokenHash } from './auth.js';
import { CONFIG, type Config } from './config.js';
import { Database, type Job, type NotificationStatus } from './database.js';
import { ApiException, requestId, Validate } from './http.js';
import { GiveUp, JobRunner, JobsModule, RetryLater, type JobContext } from './jobs.js';
import { MailDeliveryError, Mailer } from './mail.js';
import { notifyJobType, SubmissionService, SubmissionsModule } from './submissions.js';

const recentShown = 10;
const peopleShown = 1_000;

/** One line, without control characters, for a subject or a line of an email. */
const oneLine = (text: string) =>
  [...text]
    .map((character) => {
      const code = character.charCodeAt(0);
      return code < 0x20 || code === 0x7f ? ' ' : character;
    })
    .join('')
    .trim();

const formMissing = () => new ApiException(404, 'not_found', 'Form not found.');

/** The id of one email about one response to one member; also the provider's idempotency key. */
export const deliveryId = (submissionId: string, userId: string) =>
  tokenHash(`notify:${submissionId}:${userId}`);

/**
 * Team notifications. Each member chosen for a form gets their own short email about each new
 * response: never its answers, never the address of anyone else told. Who may receive one, and
 * whether the response still counts, is checked again as each email is sent.
 *
 * Delivery is at least once with deduplication, not exactly once: an email already recorded as
 * sent is never sent again, and a retry after an uncertain outcome (a timeout) reuses the
 * delivery's key, which Resend honours for 24 hours. A delivery whose outcome stayed unknown is
 * recorded as `uncertain`, never as `sent`.
 */
@Injectable()
export class Notifications implements OnModuleInit {
  constructor(
    private readonly db: Database,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly runner: JobRunner,
    private readonly mailer: Mailer,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    this.runner.register(notifyJobType, (job, context) => this.deliver(job, context));
  }

  private get emailEnabled() {
    return this.config.NOTIFICATION_EMAIL === 'on' && this.mailer.configured;
  }

  async get(orgId: string, userId: string, formId: string): Promise<FormNotifications> {
    await this.access.require(orgId, userId, 'forms.read');
    const form = await this.db.forms.findOne({ _id: formId, orgId });
    if (!form) {
      throw formMissing();
    }
    const [memberships, deliveries] = await Promise.all([
      this.db.memberships.find({ orgId }, { limit: peopleShown, sort: { _id: 1 } }).toArray(),
      this.db.notificationDeliveries
        .find({ orgId, formId }, { sort: { createdAt: -1, _id: 1 }, limit: recentShown })
        .toArray(),
    ]);
    const userIds = [
      ...new Set([
        ...memberships.map(({ userId: member }) => member),
        ...deliveries.map((d) => d.userId),
      ]),
    ];
    const users = await this.db.users
      .find({ _id: { $in: userIds } }, { projection: { email: 1, firstName: 1, lastName: 1 } })
      .toArray();
    const person = (member: string) => {
      const user = users.find(({ _id }) => _id === member);
      if (!user) {
        return null;
      }
      const name = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
      return { id: user._id, name: name || null, email: user.email };
    };
    return {
      revision: form.revision,
      emailEnabled: this.emailEnabled,
      recipients: form.notifyUserIds ?? [],
      people: memberships.flatMap((membership) => {
        const found = person(membership.userId);
        return found ? [{ ...found, canReceive: allows(membership.role, 'submissions.read') }] : [];
      }),
      recent: deliveries.map((delivery) => ({
        id: delivery._id,
        recipient: person(delivery.userId),
        status: delivery.status,
        test: delivery.test,
        attempts: delivery.attempts,
        reason: delivery.reason ?? null,
        at: (delivery.sentAt ?? delivery.updatedAt).toISOString(),
      })),
    };
  }

  async set(
    orgId: string,
    userId: string,
    formId: string,
    input: z.infer<typeof setFormNotifications>,
    request: string,
  ) {
    await this.db.transaction(async (session) => {
      await this.access.require(orgId, userId, 'forms.manage', { session, lock: true });
      const form = await this.db.forms.findOneAndUpdate(
        { _id: formId, orgId },
        { $inc: { lockSequence: 1 } },
        { session, returnDocument: 'after' },
      );
      if (!form) {
        throw formMissing();
      }
      if (form.revision !== input.revision) {
        throw new ApiException(
          409,
          'stale_form',
          'This form changed since you opened it. Reload it and try again.',
        );
      }
      if (form.status === 'archived') {
        throw new ApiException(409, 'form_archived', 'Restore this form to change it.');
      }
      const chosen = [...new Set(input.userIds)];
      const members = await this.db.memberships
        .find({ orgId, userId: { $in: chosen } }, { session })
        .toArray();
      const eligible = chosen.every((member) =>
        members.some(
          (membership) =>
            membership.userId === member && allows(membership.role, 'submissions.read'),
        ),
      );
      if (!eligible) {
        throw new ApiException(422, 'validation_failed', 'Choose people who can read responses.', {
          userIds: 'Choose people who can read responses.',
        });
      }
      await this.db.forms.updateOne(
        { _id: formId },
        {
          $set: { notifyUserIds: chosen, updatedAt: new Date() },
          $inc: { revision: 1 },
        },
        { session },
      );
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'form.notifications_changed',
        resource: { type: 'form', id: formId },
        requestId: request,
        details: { recipients: chosen.length },
      });
    });
    return this.get(orgId, userId, formId);
  }

  /** The job: one email per recipient, each recorded on its own. */
  private async deliver(job: Job, context: JobContext) {
    const { submissionId, testerId } = job.payload;
    if (typeof submissionId !== 'string') {
      return { cancelled: 'bad_payload' };
    }
    const submission = await this.db.submissions.findOne({ _id: submissionId });
    if (submission?.status !== 'accepted') {
      return { cancelled: submission ? 'not_accepted' : 'submission_missing' };
    }
    if (submission.restrictedAt) {
      return { cancelled: 'restricted' };
    }
    const form = await this.db.forms.findOne({ _id: submission.formId, orgId: submission.orgId });
    const website = form && (await this.db.websites.findOne({ _id: form.websiteId }));
    if (!form || !website) {
      return { cancelled: 'form_missing' };
    }
    const test = submission.source === 'test';
    // A test tells only the member who sent it; a real response tells the form's recipients.
    const recipients = test
      ? typeof testerId === 'string'
        ? [testerId]
        : []
      : [...new Set(form.notifyUserIds ?? [])];
    const finalAttempt = context.attempt >= job.maxAttempts;
    let unfinished = false;

    for (const recipient of recipients) {
      if (context.signal.aborted) {
        throw new RetryLater('stopped');
      }
      // Marked spam, restricted or deleted since the job began: stop before telling anyone else.
      const current = await this.db.submissions.findOne(
        { _id: submissionId },
        { projection: { status: 1, restrictedAt: 1 } },
      );
      if (current?.status !== 'accepted') {
        return { cancelled: current ? 'not_accepted' : 'submission_missing' };
      }
      if (current.restrictedAt) {
        return { cancelled: 'restricted' };
      }
      const key = deliveryId(submissionId, recipient);
      const now = new Date();
      const delivery = await this.db.notificationDeliveries.findOneAndUpdate(
        { _id: key },
        {
          $setOnInsert: {
            orgId: submission.orgId,
            formId: submission.formId,
            submissionId,
            userId: recipient,
            test,
            status: 'pending',
            attempts: 0,
            createdAt: now,
            updatedAt: now,
          },
        },
        { upsert: true, returnDocument: 'after' },
      );
      if (!delivery || ['sent', 'skipped', 'failed'].includes(delivery.status)) {
        continue;
      }
      const settle = (status: NotificationStatus, reason: string | null, extra = {}) =>
        this.db.notificationDeliveries.updateOne(
          { _id: key, status: { $ne: 'sent' } },
          {
            $set: { status, updatedAt: new Date(), ...extra, ...(reason !== null && { reason }) },
            ...(reason === null && { $unset: { reason: true as const } }),
          },
        );

      const membership = await this.access.find(submission.orgId, recipient);
      const user =
        membership &&
        (await this.db.users.findOne({ _id: recipient }, { projection: { email: 1 } }));
      if (!membership || !allows(membership.role, 'submissions.read') || !user?.email) {
        await settle('skipped', 'no_access');
        continue;
      }
      if (!this.emailEnabled) {
        await settle('skipped', 'email_disabled');
        continue;
      }
      await this.db.notificationDeliveries.updateOne(
        { _id: key },
        { $inc: { attempts: 1 }, $set: { updatedAt: new Date() } },
      );
      const formName = oneLine(form.name);
      const link = new URL(
        `/organizations/${submission.orgId}/forms/${submission.formId}`,
        this.config.appOrigin,
      ).href;
      try {
        const { messageId } = await this.mailer.send({
          to: user.email,
          subject: `${test ? '[Test] ' : ''}New response to ${formName}`,
          text: [
            `${formName} on ${oneLine(website.name)} has a new ${test ? 'test ' : ''}response.`,
            '',
            `View it in Nithly: ${link}`,
            '',
            test
              ? 'You get this email because you sent a test response from the form’s preview.'
              : 'You get this email because you’re set to hear about responses to this form. To change who does, open the form’s settings.',
          ].join('\n'),
          idempotencyKey: key,
        });
        await settle('sent', null, {
          sentAt: new Date(),
          ...(messageId && { providerMessageId: messageId }),
        });
      } catch (error) {
        if (!(error instanceof MailDeliveryError)) {
          throw error;
        }
        const { reason, status, code } = error.details;
        const why = code ?? (status ? `${reason}_${status}` : reason);
        if (!error.retryable) {
          await settle('failed', why);
        } else if (error.uncertain) {
          // It may have been sent. A retry reuses the key; if none settles it, it stays uncertain.
          await settle('uncertain', why);
          unfinished = !finalAttempt || unfinished;
        } else {
          await settle(
            finalAttempt ? 'failed' : 'pending',
            finalAttempt ? 'attempts_exhausted' : why,
          );
          unfinished = !finalAttempt || unfinished;
        }
      }
    }
    if (unfinished) {
      throw new RetryLater('delivery_pending');
    }
    if (finalAttempt && recipients.length > 0) {
      const open = await this.db.notificationDeliveries.countDocuments({
        submissionId,
        status: { $in: ['pending', 'uncertain'] },
      });
      if (open > 0) {
        throw new GiveUp('attempts_exhausted');
      }
    }
    return undefined;
  }
}

@Controller('organizations/:orgId/forms/:formId')
class NotificationsController {
  constructor(
    private readonly notifications: Notifications,
    private readonly submissions: SubmissionService,
    private readonly auth: AuthService,
  ) {}

  @Get('notifications')
  async get(
    @Req() request: Request,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.notifications.get(orgId, user._id, formId);
  }

  @Put('notifications')
  async set(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Body(new Validate(setFormNotifications)) body: z.infer<typeof setFormNotifications>,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.notifications.set(orgId, user._id, formId, body, requestId(response));
  }

  @Post('submissions/:submissionId/spam')
  @HttpCode(200)
  async spam(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Param('submissionId', new Validate(id)) submissionId: string,
  ): Promise<ReviewResult> {
    const { user } = await this.auth.requireSession(request);
    return this.submissions.review({
      orgId,
      userId: user._id,
      formId,
      submissionId,
      status: 'spam',
      requestId: requestId(response),
    });
  }

  @Post('submissions/:submissionId/not-spam')
  @HttpCode(200)
  async notSpam(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Param('submissionId', new Validate(id)) submissionId: string,
  ): Promise<ReviewResult> {
    const { user } = await this.auth.requireSession(request);
    return this.submissions.review({
      orgId,
      userId: user._id,
      formId,
      submissionId,
      status: 'accepted',
      requestId: requestId(response),
    });
  }
}

@Module({
  imports: [AuthModule, AccessModule, AuditModule, JobsModule, SubmissionsModule],
  controllers: [NotificationsController],
  providers: [Notifications, Mailer],
  exports: [Notifications],
})
export class NotificationsModule {}
