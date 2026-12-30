import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { describeError, Logger } from '../logging/logger.js';
import { MailRepository, type MailDay, type MailStream } from './mail.repository.js';
import type { MailDeliveryError } from './mail.js';

/**
 * `refused`: the provider refuses the account, its key or the sender. `quota`: the account's quota
 * is used up. `failing`: nothing has got through several times in a row.
 */
export type MailProblem = 'refused' | 'quota' | 'failing';

const dayMs = 86_400_000;
const keptMs = 100 * dayMs;
const failingAfter = 3;
/** With no newer email to say otherwise, a failure stops being news after this long. */
const newsMs = dayMs;

/** Provider answers that are about the account or its key, not about one email. */
export const accountCodes: ReadonlySet<string> = new Set([
  'missing_api_key',
  'invalid_api_key',
  'restricted_api_key',
  'suspended_api_key',
  'invalid_from_address',
]);
export const quotaCodes: ReadonlySet<string> = new Set([
  'daily_quota_exceeded',
  'monthly_quota_exceeded',
]);

const dayOf = (at: Date) => at.toISOString().slice(0, 10);

/**
 * What becomes of Nithly's own email, by day: how much of the provider account it uses, and
 * whether it is getting through. Businesses' email keeps its own counts and leaves room for this.
 */
@Injectable()
export class MailRecord {
  constructor(
    private readonly repository: MailRepository,
    private readonly logger: Logger,
  ) {}

  private async write(
    stream: MailStream,
    at: Date,
    update: {
      $inc: Partial<Record<'sent' | 'failed' | 'failedInARow', number>>;
      $set: Partial<MailDay>;
    },
  ) {
    const day = dayOf(at);
    try {
      await this.repository.days.updateOne(
        { _id: `${stream}:${day}` },
        {
          ...update,
          $setOnInsert: { stream, day, expiresAt: new Date(at.getTime() + keptMs) },
        },
        { upsert: true },
      );
    } catch (error) {
      // The email's own outcome is what matters to whoever sent it.
      this.logger.error({ event: 'mail_record_failed', ...describeError(error) });
    }
  }

  accepted(stream: MailStream, at = new Date()) {
    return this.write(stream, at, { $inc: { sent: 1 }, $set: { failedInARow: 0 } });
  }

  async failed(stream: MailStream, error: MailDeliveryError, at = new Date()) {
    const { reason, status, code } = error.details;
    const why = code ?? (status ? `${reason}_${status}` : reason);
    this.logger.warn({ event: 'mail_failed', outcome: stream, reason: why });
    // The provider answered, and it was about this one email: the service works.
    const aboutThisEmail = !error.retryable && !accountCodes.has(why) && status !== 401;
    await this.write(stream, at, {
      $inc: { failed: 1, ...(!aboutThisEmail && { failedInARow: 1 }) },
      $set: aboutThisEmail ? {} : { lastFailure: { code: why, at } },
    });
  }

  /** What is wrong with a stream now, going by its latest emails. */
  async problems(stream: MailStream, now = new Date(), session?: ClientSession) {
    const days = [now, new Date(now.getTime() - dayMs)].map((at) => `${stream}:${dayOf(at)}`);
    const recent = await this.repository.days
      .find({ _id: { $in: days } }, { sort: { day: -1 }, ...(session && { session }) })
      .toArray();
    // The newest day that says anything: a success resets its count.
    const latest = recent.find(({ sent, lastFailure }) => sent || lastFailure);
    const { failedInARow = 0, lastFailure } = latest ?? {};
    if (!lastFailure || failedInARow === 0 || now.getTime() - lastFailure.at.getTime() > newsMs) {
      return [];
    }
    const { code, at } = lastFailure;
    // A daily quota starts again with the day.
    const over = code !== 'daily_quota_exceeded' || dayOf(at) === dayOf(now);
    const found: MailProblem[] = [
      ...(accountCodes.has(code) || code === 'rejected_401' ? (['refused'] as const) : []),
      ...(quotaCodes.has(code) && over ? (['quota'] as const) : []),
      ...(failedInARow >= failingAfter ? (['failing'] as const) : []),
    ];
    return found;
  }

  /** Emails accepted on the days from `from` to `to`, by stream. */
  async used(from: string, to: string, session?: ClientSession) {
    const days = await this.repository.days
      .find({ day: { $gte: from, $lte: to } }, { limit: 200, ...(session && { session }) })
      .toArray();
    const total = (stream: MailStream) =>
      days.reduce((sum, day) => sum + (day.stream === stream ? (day.sent ?? 0) : 0), 0);
    return { account: total('account'), notifications: total('notifications') };
  }
}
