import { Inject, Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { type Config, CONFIG } from '../../config/config.js';
import { type Mail, MailDeliveryError, sendMail } from '../../platform/mail/mail.js';
import { EmailDays } from './email-days.js';
import { EmailPolicy, type Limits, settingsId } from './email-policy.js';
import { minuteMs, nextDay, nextMonth, platformOwner } from './email-time.js';
import { type EmailSettings, MessagingRepository } from './messaging.repository.js';

/** What came of handing an email to the provider. */
export type Handover =
  | { kind: 'accepted'; providerId?: string }
  /** It said no, and would again. */
  | { kind: 'refused'; reason: string }
  /** It said no, or never heard: later may work. */
  | { kind: 'later'; reason: string; delayMs: number }
  /** It may have it. */
  | { kind: 'unknown'; reason: string; delayMs: number }
  /** It had this email before, differently put: the first one stands. */
  | { kind: 'repeated' };

/** Provider answers that are about the account or its key, not about the email. */
const accountCodes = new Set([
  'missing_api_key',
  'invalid_api_key',
  'restricted_api_key',
  'suspended_api_key',
  'invalid_from_address',
]);
const quotas = new Map([
  ['daily_quota_exceeded', nextDay],
  ['monthly_quota_exceeded', nextMonth],
]);

/** The one way customer email leaves, and what the provider says about the account itself. */
@Injectable()
export class EmailOutlet {
  constructor(
    private readonly repository: MessagingRepository,
    private readonly policy: EmailPolicy,
    private readonly days: EmailDays,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** When there is room again under what this stream may use in all, or null if there is now. */
  async full(limits: Limits, now: Date, session?: ClientSession): Promise<Date | null> {
    if ((await this.days.inMonth(now, session)) >= limits.monthly) {
      return nextMonth(now);
    }
    return (await this.days.on(platformOwner, now, session)).all >= limits.daily
      ? nextDay(now)
      : null;
  }

  async deliver(mail: Mail): Promise<Handover> {
    try {
      const { messageId } = await sendMail(this.config.customerEmail, mail);
      await this.working();
      return { kind: 'accepted', ...(messageId && { providerId: messageId }) };
    } catch (error) {
      if (!(error instanceof MailDeliveryError)) {
        throw error;
      }
      return this.explain(error);
    }
  }

  private async explain(error: MailDeliveryError): Promise<Handover> {
    const { code, status } = error.details;
    const now = new Date();
    const quota = code && quotas.get(code);
    if (quota) {
      await this.note({ quotaUntil: quota(now) });
      this.policy.alert('provider_quota', code);
      return { kind: 'later', reason: 'email_capacity', delayMs: minuteMs };
    }
    if ((code && accountCodes.has(code)) || status === 401) {
      await this.note({ refused: { code: code ?? 'unauthorized', at: now } });
      this.policy.alert('provider_refused', code ?? 'unauthorized');
      return { kind: 'later', reason: 'email_service', delayMs: 5 * minuteMs };
    }
    if (code === 'invalid_idempotent_request') {
      return { kind: 'repeated' };
    }
    if (code === 'concurrent_idempotent_requests') {
      return { kind: 'unknown', reason: 'email_service', delayMs: 5_000 };
    }
    if (status === 429) {
      return { kind: 'later', reason: 'email_pace', delayMs: 2_000 };
    }
    if (error.neverArrived) {
      return { kind: 'later', reason: 'email_service', delayMs: minuteMs };
    }
    return error.retryable
      ? { kind: 'unknown', reason: 'email_service', delayMs: minuteMs }
      : { kind: 'refused', reason: 'email_refused' };
  }

  private async note(fields: Partial<EmailSettings>) {
    await this.repository.settings.updateOne(
      { _id: settingsId },
      { $set: fields, $setOnInsert: { access: 'selected' } },
      { upsert: true },
    );
  }

  /** The provider accepts email again. Almost always there is nothing to change. */
  private async working() {
    await this.repository.settings.updateOne(
      { _id: settingsId, refused: { $exists: true } },
      { $unset: { refused: true } },
    );
  }
}
