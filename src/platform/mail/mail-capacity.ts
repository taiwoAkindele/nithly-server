import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { Database } from '../../database/database.js';
import { describeError, Logger } from '../logging/logger.js';
import { type MailLimitValues, mailLimitsOf } from './mail-limits.js';
import {
  MailRepository,
  type MailSettings,
  type MailStream,
  mailStreams,
  type MailUsage,
} from './mail.repository.js';

const dayMs = 86_400_000;
const keptMs = 100 * dayMs;
/** Providers count UTC days and months. */
const dayOf = (at: Date) => at.toISOString().slice(0, 10);
const monthOf = (at: Date) => at.toISOString().slice(0, 7);
const nextDay = (at: Date) => new Date((Math.floor(at.getTime() / dayMs) + 1) * dayMs);
const nextMonth = (at: Date) => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));

type Period = 'daily' | 'monthly';
type Counted = Record<MailStream, number> & { outside: number; total: number };
const counted = (usage: MailUsage | null): Counted => {
  const by = Object.fromEntries(
    mailStreams.map((stream) => [stream, usage?.sent?.[stream] ?? 0]),
  ) as Record<MailStream, number>;
  const outside = usage?.outside ?? 0;
  return { ...by, outside, total: mailStreams.reduce((sum, name) => sum + by[name], outside) };
};

/** What is left for one stream, after what is kept for those before it. */
const roomFor = (
  stream: Exclude<MailStream, 'account'>,
  period: Period,
  limits: MailLimitValues,
  used: Counted,
) => {
  const keep = (kept: number, already: number) => Math.max(0, kept - already);
  const signIn = keep(limits[`sign-in-${period}`], used.account);
  const reserve = keep(limits[`reserve-${period}`], used.account + used.security);
  const forTeams = keep(limits[`notifications-${period}`], used.notifications);
  const free = limits[`provider-${period}`] - used.total;
  switch (stream) {
    case 'security':
      return free - signIn;
    case 'notifications':
      return Math.min(forTeams, free - reserve);
    case 'confirmations':
      return free - reserve - forTeams;
  }
};

/** The provider's own count of what the account used, from its answer. */
export type ProviderUsage = { daily?: number; monthly?: number };

/**
 * One provider account, shared by every kind of email. Each email takes its place here before it
 * goes, in a transaction, so many servers at once can't pass a limit. Sign-in email is counted
 * and never refused: when the account is full, that is for the provider to say.
 */
@Injectable()
export class MailCapacity {
  constructor(
    private readonly repository: MailRepository,
    private readonly db: Database,
    private readonly logger: Logger,
  ) {}

  async limits(session?: ClientSession) {
    const chosen = await this.repository.settings.findOne(
      { _id: 'limits' },
      session ? { session } : {},
    );
    return mailLimitsOf(chosen?.values);
  }

  async setLimits(values: MailSettings['values'], session: ClientSession) {
    await this.repository.settings.replaceOne(
      { _id: 'limits' },
      { values },
      { upsert: true, session },
    );
  }

  async chosen(session?: ClientSession) {
    const settings = await this.repository.settings.findOne(
      { _id: 'limits' },
      session ? { session } : {},
    );
    return settings?.values ?? {};
  }

  /** One after the other: a transaction takes one operation at a time. */
  async used(now: Date, session?: ClientSession) {
    const option = session ? { session } : {};
    return {
      daily: counted(await this.repository.usage.findOne({ _id: dayOf(now) }, option)),
      monthly: counted(await this.repository.usage.findOne({ _id: monthOf(now) }, option)),
    };
  }

  /** What one stream may still use today and this month. */
  async room(stream: Exclude<MailStream, 'account'>, now: Date, session?: ClientSession) {
    const limits = await this.limits(session);
    const used = await this.used(now, session);
    return {
      daily: Math.max(0, roomFor(stream, 'daily', limits, used.daily)),
      monthly: Math.max(0, roomFor(stream, 'monthly', limits, used.monthly)),
    };
  }

  /** When there is room again for a stream, or null if there is now. */
  async full(stream: Exclude<MailStream, 'account'>, now: Date, session?: ClientSession) {
    const { daily, monthly } = await this.room(stream, now, session);
    return monthly <= 0 ? nextMonth(now) : daily <= 0 ? nextDay(now) : null;
  }

  /** Counts one email of a stream, or takes it back. */
  async count(stream: MailStream, now: Date, session?: ClientSession, by: 1 | -1 = 1) {
    for (const [_id, from] of [
      [dayOf(now), now],
      [monthOf(now), nextMonth(now)],
    ] as const) {
      await this.repository.usage.updateOne(
        { _id },
        {
          $inc: { [`sent.${stream}`]: by },
          $setOnInsert: { expiresAt: new Date(from.getTime() + keptMs) },
        },
        { upsert: true, ...(session && { session }) },
      );
    }
  }

  /** Takes a place for one email, or says when there will be one. */
  take(stream: Exclude<MailStream, 'account'>, now: Date) {
    return this.db.transaction(async (session) => {
      const full = await this.full(stream, now, session);
      if (!full) {
        await this.count(stream, now, session);
      }
      return full;
    });
  }

  /** Raises what others used, when the provider counts more than Nithly does. */
  private async outside(_id: string, theirs: number, ours: Counted) {
    const outside = theirs - (ours.total - ours.outside);
    if (outside > ours.outside) {
      await this.repository.usage.updateOne({ _id }, { $max: { outside } });
    }
  }

  /** Learns from the provider's answer. An email's own outcome never depends on it. */
  async observe({ daily, monthly }: ProviderUsage, now = new Date()) {
    if (daily === undefined && monthly === undefined) {
      return;
    }
    try {
      const ours = await this.used(now);
      if (daily !== undefined) {
        await this.outside(dayOf(now), daily, ours.daily);
      }
      if (monthly !== undefined) {
        await this.outside(monthOf(now), monthly, ours.monthly);
      }
    } catch (error) {
      this.logger.error({ event: 'mail_record_failed', ...describeError(error) });
    }
  }

  /** The provider says the account is used up, whatever was counted: nothing more is offered. */
  async exhausted(period: Period, now = new Date()) {
    const limits = await this.limits();
    await this.observe({ [period]: limits[`provider-${period}`] }, now);
  }
}
