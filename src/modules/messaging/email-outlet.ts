import { Inject, Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { type Config, CONFIG } from '../../config/config.js';
import { type Mail, MailDeliveryError, sendMail } from '../../platform/mail/mail.js';
import { MailCapacity } from '../../platform/mail/mail-capacity.js';
import { MailRecord } from '../../platform/mail/mail-record.js';
import { Continuity } from '../../platform/safety/continuity.js';
import type { LimitValues } from './email-limits.js';
import { EmailPolicy } from './email-policy.js';
import { hourMs, minuteMs, nextDay, nextMonth } from './email-time.js';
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

/** `email_above_quota` doesn't say when it ends, so it is asked again now and then. */
const quotaEnds = (code: string | undefined, at: Date) =>
  code === 'monthly_quota_exceeded'
    ? nextMonth(at)
    : code === 'daily_quota_exceeded'
      ? nextDay(at)
      : new Date(at.getTime() + hourMs);
/** How soon to ask again whether sign-in email is getting through. */
const recheckMs = 10 * minuteMs;

/** The one way customer email leaves, and what the provider says about the account itself. */
@Injectable()
export class EmailOutlet {
  constructor(
    private readonly repository: MessagingRepository,
    private readonly policy: EmailPolicy,
    private readonly provider: MailCapacity,
    private readonly record: MailRecord,
    private readonly continuity: Continuity,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** Whether this email goes out through the same provider account as Nithly's own. */
  private async shared(session?: ClientSession) {
    return (
      this.config.customerEmail.provider === 'resend' &&
      (await this.provider.limits(session))['separate-account'] === 0
    );
  }

  /**
   * What this email may use today and this month, and how much of it it has. While it shares the
   * provider's account, everything else comes first: see MailCapacity.
   */
  async capacity(limits: LimitValues, now: Date, session?: ClientSession) {
    const shared = await this.shared(session);
    const used = await this.provider.used(now, session);
    const room = shared
      ? await this.provider.room('confirmations', now, session)
      : { daily: Infinity, monthly: Infinity };
    const of = (period: 'daily' | 'monthly') => ({
      used: used[period].confirmations,
      limit: Math.min(limits[period], used[period].confirmations + room[period]),
    });
    return { shared, daily: of('daily'), monthly: of('monthly') };
  }

  /**
   * Takes a place for one email in the caller's transaction, or says when there will be one.
   * `security`: a check of a reply address, which comes before businesses' own email.
   */
  async take(
    stream: 'security' | 'confirmations',
    limits: LimitValues,
    now: Date,
    session: ClientSession,
  ): Promise<Date | null> {
    const full =
      stream === 'confirmations'
        ? await this.full(limits, now, session)
        : (await this.shared(session))
          ? await this.provider.full(stream, now, session)
          : null;
    if (!full) {
      await this.provider.count(stream, now, session);
    }
    return full;
  }

  /** When there is room again under what this email may use, or null if there is now. */
  private async full(limits: LimitValues, now: Date, session: ClientSession): Promise<Date | null> {
    const { shared, daily, monthly } = await this.capacity(limits, now, session);
    if (monthly.used >= monthly.limit) {
      return nextMonth(now);
    }
    if (daily.used >= daily.limit) {
      return nextDay(now);
    }
    // One account: while people can't sign in for want of it, nothing else asks it for more.
    const starved = shared && (await this.record.signInProblems(now, session));
    return starved && starved.some((problem) => problem !== 'failing')
      ? new Date(now.getTime() + recheckMs)
      : null;
  }

  async deliver(mail: Mail): Promise<Handover> {
    const { deployment } = this.continuity;
    try {
      const { messageId, usage } = await sendMail(this.config.customerEmail, {
        ...mail,
        tags: { ...mail.tags, ...(deployment && { deployment }) },
      });
      await this.working();
      if (await this.shared()) {
        await this.provider.observe(usage);
      }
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
    const { scope } = error;
    const now = new Date();
    if (scope === 'quota') {
      await this.note({ quotaUntil: quotaEnds(code, now) });
      if (code !== 'email_above_quota' && (await this.shared())) {
        await this.provider.exhausted(code === 'monthly_quota_exceeded' ? 'monthly' : 'daily', now);
      }
      this.policy.alert('provider_quota', code ?? 'quota');
      return { kind: 'later', reason: 'email_capacity', delayMs: minuteMs };
    }
    if (scope === 'account') {
      // Known or not, it says nothing about the person: their email waits, and support is told.
      const why = code ?? `rejected_${status ?? 'unknown'}`;
      await this.note({ refused: { code: why, at: now } });
      this.policy.alert('provider_refused', why);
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
    if (scope === 'rate') {
      return { kind: 'later', reason: 'email_pace', delayMs: 2_000 };
    }
    if (error.neverArrived) {
      return { kind: 'later', reason: 'email_service', delayMs: minuteMs };
    }
    return scope === 'email'
      ? { kind: 'refused', reason: 'email_refused' }
      : { kind: 'unknown', reason: 'email_service', delayMs: minuteMs };
  }

  private async note(fields: Partial<EmailSettings>) {
    await this.repository.settings.updateOne(
      { _id: settingsId },
      { $set: fields, $setOnInsert: { access: 'everyone' } },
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
