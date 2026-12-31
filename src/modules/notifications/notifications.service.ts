import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { setFormNotifications, type FormNotifications } from '@nithly/contracts';
import type { z } from 'zod';
import { ApiException } from '../../common/http.js';
import { countEvent } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { type Config, CONFIG } from '../../config/config.js';
import { UsersRepository } from '../../core/users.repository.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database } from '../../database/database.js';
import { AccessService, allows } from '../../platform/access/access.service.js';
import { systemScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { GiveUp, type JobContext, Postpone, RetryLater } from '../../platform/jobs/job-queue.js';
import { eventJobKey, Events } from '../../platform/jobs/events.js';
import { JobRunner } from '../../platform/jobs/job-runner.js';
import type { Job } from '../../platform/jobs/jobs.repository.js';
import { MailDeliveryError, Mailer, MailWaits } from '../../platform/mail/mail.js';
import { tokenHash } from '../../platform/crypto/tokens.js';
import { FormCatalog } from '../form-catalog/index.js';
import { ResponseRecords, submissionAccepted } from '../submissions/index.js';
import { WebsiteCatalog } from '../websites/index.js';
import { DeliveriesRepository, type NotificationStatus } from './deliveries.repository.js';

/** The job that tells the team about an accepted response: one per response. */
export const notifyJobType = 'submission.notify';
export const notifyJobKey = (submissionId: string) => eventJobKey(notifyJobType, submissionId);

/** News of a response is worth waiting this long for, and no longer. */
const newsMs = 24 * 60 * 60_000;
/** How soon to ask again an email service that refuses the whole account. */
const refusedMs = 10 * 60_000;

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
    private readonly forms: FormCatalog,
    private readonly workspacesRepository: WorkspacesRepository,
    private readonly deliveriesRepository: DeliveriesRepository,
    private readonly usersRepository: UsersRepository,
    private readonly responses: ResponseRecords,
    private readonly websites: WebsiteCatalog,
    private readonly db: Database,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly runner: JobRunner,
    private readonly events: Events,
    private readonly mailer: Mailer,
    private readonly limits: RateLimitsRepository,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    this.runner.register(notifyJobType, (job, context) => this.deliver(job, context));
    this.events.subscribe(submissionAccepted, { job: notifyJobType });
  }

  private get emailEnabled() {
    return this.config.mail.notifications && this.mailer.configured;
  }

  async get(orgId: string, userId: string, formId: string): Promise<FormNotifications> {
    const scope = await this.access.require(orgId, userId, 'forms.read');
    const form = await this.forms.find(scope, formId);
    if (!form) {
      throw formMissing();
    }
    const [memberships, deliveries] = await Promise.all([
      this.workspacesRepository
        .memberships(scope)
        .find({}, { limit: peopleShown, sort: { _id: 1 } })
        .toArray(),
      this.deliveriesRepository
        .notificationDeliveries(scope)
        .find({ formId }, { sort: { createdAt: -1, _id: 1 }, limit: recentShown })
        .toArray(),
    ]);
    const userIds = [
      ...new Set([
        ...memberships.map(({ userId: member }) => member),
        ...deliveries.map((d) => d.userId),
      ]),
    ];
    const users = await this.usersRepository.users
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
        return found ? [{ ...found, canReceive: allows(membership, 'submissions.read') }] : [];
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
      const scope = await this.access.require(orgId, userId, 'forms.manage', {
        session,
        lock: true,
      });
      const form = await this.forms.lockForChange(scope, formId, session);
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
      const members = await this.workspacesRepository
        .memberships(scope)
        .find({ userId: { $in: chosen } }, { session })
        .toArray();
      const eligible = chosen.every((member) =>
        members.some(
          (membership) => membership.userId === member && allows(membership, 'submissions.read'),
        ),
      );
      if (!eligible) {
        throw new ApiException(422, 'validation_failed', 'Choose people who can read responses.', {
          userIds: 'Choose people who can read responses.',
        });
      }
      await this.forms.setRecipients(scope, formId, chosen, session);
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

  /**
   * Waits for its share of what the provider takes in a second. All of Nithly's email may go
   * through one account, and sign-in email must always find room there.
   */
  private async turn(signal: AbortSignal) {
    const { notificationsPerSecond } = this.config.mail;
    while (!signal.aborted) {
      const count = await countEvent(this.limits, 'email-pace', 'notifications', 1_000);
      if (count !== null && count <= notificationsPerSecond) {
        return;
      }
      await sleep(1_000 - (Date.now() % 1_000) + 20);
    }
    throw new RetryLater('stopped');
  }

  /** The job: one email per recipient, each recorded on its own. */
  private async deliver(job: Job, context: JobContext) {
    const { submissionId } = job.payload;
    if (typeof submissionId !== 'string' || !job.orgId) {
      return { cancelled: 'bad_payload' };
    }
    // The job's own stored workspace: everything it reads and writes stays inside it.
    const scope = systemScope(job.orgId, 'job');
    const submission = await this.responses.forNotification(scope, submissionId);
    if (submission?.status !== 'accepted') {
      return { cancelled: submission ? 'not_accepted' : 'submission_missing' };
    }
    if (submission.restrictedAt) {
      return { cancelled: 'restricted' };
    }
    // Stored before test mode was retired; nobody is told about these.
    if (submission.environment === 'development') {
      return { cancelled: 'development_response' };
    }
    const form = await this.forms.find(scope, submission.formId);
    const website = form && (await this.websites.find(scope, form.websiteId));
    if (!form || !website) {
      return { cancelled: 'form_missing' };
    }
    const recipients = [...new Set(form.notifyUserIds ?? [])];
    const finalAttempt = context.attempt >= job.maxAttempts;
    let unfinished = false;
    const giveUpAt = job.createdAt.getTime() + newsMs;

    for (const recipient of recipients) {
      if (context.signal.aborted) {
        throw new RetryLater('stopped');
      }
      // Marked spam, restricted or deleted since the job began: stop before telling anyone else.
      const current = await this.responses.forNotification(scope, submissionId);
      if (current?.status !== 'accepted') {
        return { cancelled: current ? 'not_accepted' : 'submission_missing' };
      }
      if (current.restrictedAt) {
        return { cancelled: 'restricted' };
      }
      const key = deliveryId(submissionId, recipient);
      const now = new Date();
      const deliveries = this.deliveriesRepository.notificationDeliveries(scope);
      // The scope adds the workspace to the filter, so an upsert stores it from there.
      const delivery = await deliveries.findOneAndUpdate(
        { _id: key },
        {
          $setOnInsert: {
            formId: submission.formId,
            submissionId,
            userId: recipient,
            test: false,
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
        deliveries.updateOne(
          { _id: key, status: { $ne: 'sent' } },
          {
            $set: { status, updatedAt: new Date(), ...extra, ...(reason !== null && { reason }) },
            ...(reason === null && { $unset: { reason: true as const } }),
          },
        );

      const member = await this.access.find(submission.orgId, recipient);
      const user =
        member &&
        (await this.usersRepository.users.findOne(
          { _id: recipient },
          { projection: { email: 1 } },
        ));
      if (!member || !allows(member.membership, 'submissions.read') || !user?.email) {
        await settle('skipped', 'no_access');
        continue;
      }
      if (!this.emailEnabled) {
        await settle('skipped', 'email_disabled');
        continue;
      }
      await deliveries.updateOne(
        { _id: key },
        { $inc: { attempts: 1 }, $set: { updatedAt: new Date() } },
      );
      await this.turn(context.signal);
      const formName = oneLine(form.name);
      const link = new URL(
        `/organizations/${submission.orgId}/forms/${submission.formId}`,
        this.config.surfaces.app,
      ).href;
      try {
        const { messageId } = await this.mailer.send('notifications', {
          to: user.email,
          subject: `New response to ${formName}`,
          text: [
            `${formName} on ${oneLine(website.name)} has a new response.`,
            '',
            `View it in Nithly: ${link}`,
            '',
            'You get this email because you’re set to hear about responses to this form. To change who does, open the form’s settings.',
          ].join('\n'),
          idempotencyKey: key,
        });
        await settle('sent', null, {
          sentAt: new Date(),
          ...(messageId && { providerMessageId: messageId }),
        });
      } catch (error) {
        const waits =
          error instanceof MailWaits
            ? { reason: 'no_capacity', until: error.until.getTime() + Math.random() * 600_000 }
            : error instanceof MailDeliveryError &&
                (error.scope === 'quota' || error.scope === 'account')
              ? {
                  reason: error.scope === 'quota' ? 'no_capacity' : 'email_service',
                  until: Date.now() + refusedMs,
                }
              : null;
        if (waits) {
          // Nothing was sent, and nothing is wrong with this person's address.
          await deliveries.updateOne({ _id: key }, { $inc: { attempts: -1 } });
          if (waits.until >= giveUpAt) {
            await settle('skipped', waits.reason);
            continue;
          }
          await settle('pending', waits.reason);
          throw new Postpone(waits.reason, waits.until - Date.now());
        }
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
      const open = await this.deliveriesRepository.notificationDeliveries(scope).countDocuments({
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
