import { Inject, Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { type Config, CONFIG } from '../../config/config.js';
import { type Mail, MailDeliveryError, sendMail } from '../../platform/mail/mail.js';
import { accountCodes, MailRecord, quotaCodes } from '../../platform/mail/mail-record.js';
import { EmailDays } from './email-days.js';
import type { LimitValues } from './email-limits.js';
import { EmailPolicy } from './email-policy.js';
import { dayOf, minuteMs, nextDay, nextMonth, platformOwner } from './email-time.js';
import { type EmailSettings, MessagingRepository, settingsId } from './messaging.repository.js';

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

const quotaEnds = (code: string, at: Date) =>
  code === 'monthly_quota_exceeded' ? nextMonth(at) : nextDay(at);
/** How soon to ask again whether sign-in email is getting through. */
const recheckMs = 10 * minuteMs;

/** The one way customer email leaves, and what the provider says about the account itself. */
@Injectable()
export class EmailOutlet {
  constructor(
    private readonly repository: MessagingRepository,
    private readonly policy: EmailPolicy,
    private readonly days: EmailDays,
    private readonly record: MailRecord,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /**
   * What this email may use today and this month, and how much of it it has. While it shares the
   * provider's account, sign-in email comes first: its reserve is never touched, and what team
   * notifications used, or sign-in email needed beyond its reserve, is no longer there to use.
   */
  async capacity(limits: LimitValues, now: Date, session?: ClientSession) {
    const day = dayOf(now);
    const month = `${day.slice(0, 7)}-01`;
    const shared = limits['reserve-daily'] > 0 || limits['reserve-monthly'] > 0;
    const nobody = { account: 0, notifications: 0 };
    // One after the other: a transaction takes one operation at a time.
    const today = await this.days.on(platformOwner, now, session);
    const soFar = await this.days.inMonth(now, session);
    const others = shared ? await this.record.used(day, day, session) : nobody;
    const othersSoFar = shared ? await this.record.used(month, day, session) : nobody;
    const left = (own: number, provider: number, reserve: number, used: typeof nobody) =>
      Math.min(own, Math.max(0, provider - used.notifications - Math.max(reserve, used.account)));
    return {
      shared,
      daily: {
        used: today.all,
        limit: left(limits.daily, limits['provider-daily'], limits['reserve-daily'], others),
      },
      monthly: {
        used: soFar,
        limit: left(
          limits.monthly,
          limits['provider-monthly'],
          limits['reserve-monthly'],
          othersSoFar,
        ),
      },
    };
  }

  /** When there is room again under what this email may use, or null if there is now. */
  async full(limits: LimitValues, now: Date, session?: ClientSession): Promise<Date | null> {
    const { shared, daily, monthly } = await this.capacity(limits, now, session);
    if (monthly.used >= monthly.limit) {
      return nextMonth(now);
    }
    if (daily.used >= daily.limit) {
      return nextDay(now);
    }
    // One account: while people can't sign in for want of it, nothing else asks it for more.
    const starved = shared && (await this.record.problems('account', now, session));
    return starved && starved.some((problem) => problem !== 'failing')
      ? new Date(now.getTime() + recheckMs)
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
    if (code && quotaCodes.has(code)) {
      await this.note({ quotaUntil: quotaEnds(code, now) });
      this.policy.alert('provider_quota', code);
      return { kind: 'later', reason: 'email_capacity', delayMs: minuteMs };
    }
    if ((code && accountCodes.has(code)) || status === 401) {
      await this.note({ refused: { code: code ?? 'unauthorized', at: now } });
      this.policy.alert('provider_refused', code ?? 'unauthorized');
      if (code === 'suspended_api_key') {
        // Going on asking, and starting again unseen once it is lifted, are both wrong.
        await this.policy.pauseEveryone('provider_suspended', now);
      }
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

  /** The provider accepts email. Almost always there is nothing to change. */
  private async working() {
    const { settings } = this.repository;
    await settings.updateOne(
      { _id: settingsId, refused: { $exists: true } },
      { $unset: { refused: true } },
    );
    if (this.config.customerEmail.transport === 'resend') {
      // It says within minutes what became of an email. Silence means its reports don't get here.
      await settings.updateOne(
        { _id: settingsId, unreportedSince: { $exists: false } },
        { $set: { unreportedSince: new Date() } },
      );
    }
  }
}
