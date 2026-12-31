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

  /** The email's own outcome is what matters to whoever sent it: a count that fails is logged. */
  async quietly(work: () => Promise<unknown>) {
    try {
      await work();
    } catch (error) {
      this.logger.error({ event: 'mail_record_failed', ...describeError(error) });
    }
  }

  private async write(
    stream: MailStream,
    at: Date,
    update: {
      $inc: Partial<Record<'sent' | 'failed' | 'failedInARow', number>>;
      $set: Partial<MailDay>;
    },
  ) {
    const day = dayOf(at);
    await this.quietly(() =>
      this.repository.days.updateOne(
        { _id: `${stream}:${day}` },
        {
          ...update,
          $setOnInsert: { stream, day, expiresAt: new Date(at.getTime() + keptMs) },
        },
        { upsert: true },
      ),
    );
  }

  accepted(stream: MailStream, at = new Date()) {
    return this.write(stream, at, { $inc: { sent: 1 }, $set: { failedInARow: 0, lastSentAt: at } });
  }

  async failed(stream: MailStream, error: MailDeliveryError, at = new Date()) {
    const { reason, status, code } = error.details;
    const why = code ?? (status ? `${reason}_${status}` : reason);
    this.logger.warn({ event: 'mail_failed', outcome: stream, reason: why });
    const { scope } = error;
    // The provider answered, and it was about this one email: the service works.
    const aboutThisEmail = scope === 'email';
    await this.write(stream, at, {
      $inc: { failed: 1, ...(!aboutThisEmail && { failedInARow: 1 }) },
      $set: aboutThisEmail ? {} : { lastFailure: { code: why, scope, at } },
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
    const { code, scope, at } = lastFailure;
    // A daily quota starts again with the day.
    const over = code !== 'daily_quota_exceeded' || dayOf(at) === dayOf(now);
    const found: MailProblem[] = [
      ...(scope === 'account' ? (['refused'] as const) : []),
      ...(scope === 'quota' && over ? (['quota'] as const) : []),
      ...(failedInARow >= failingAfter ? (['failing'] as const) : []),
    ];
    return found;
  }

  /**
   * What is wrong with sign-in email. Another stream refused by the same account means that the
   * next sign-in email will be too, so it doesn't wait for one to fail.
   */
  async signInProblems(now = new Date(), session?: ClientSession): Promise<MailProblem[]> {
    const own = await this.problems('account', now, session);
    if (own.length > 0) {
      return own;
    }
    for (const stream of ['security', 'notifications'] as const) {
      const shared = (await this.problems(stream, now, session)).filter(
        (problem) => problem !== 'failing',
      );
      if (shared.length > 0 && !(await this.worksSince(stream, now, session))) {
        return shared;
      }
    }
    return [];
  }

  /** Whether sign-in email was accepted after another stream last failed. */
  private async worksSince(stream: MailStream, now: Date, session?: ClientSession) {
    const option = session ? { session } : {};
    const day = dayOf(now);
    const account = await this.repository.days.findOne({ _id: `account:${day}` }, option);
    const other = await this.repository.days.findOne({ _id: `${stream}:${day}` }, option);
    return Boolean(
      account?.lastSentAt && other?.lastFailure && account.lastSentAt > other.lastFailure.at,
    );
  }
}
