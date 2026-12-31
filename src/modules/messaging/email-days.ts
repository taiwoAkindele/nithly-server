import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { dayMs, dayOf } from './email-time.js';
import { type EmailDay, MessagingRepository, type Reviewed } from './messaging.repository.js';
import { type Counts, countsSince, protection } from './email-protection.js';

const none: Counts = { emails: 0, bounced: 0, complained: 0 };

type Count = 'emails' | 'delivered' | 'bounced' | 'complained';
const keptMs = 100 * dayMs;

/** Counts by day, for limits and protection. They name workspaces and workflows, never people. */
@Injectable()
export class EmailDays {
  constructor(private readonly repository: MessagingRepository) {}

  async add(owner: string, count: Count, at: Date, session: ClientSession) {
    const day = dayOf(at);
    await this.repository.days.updateOne(
      { _id: `${owner}:${day}` },
      {
        $inc: { [count]: 1 },
        $setOnInsert: { owner, day, expiresAt: new Date(at.getTime() + keptMs) },
      },
      { upsert: true, session },
    );
  }

  async on(owner: string, at: Date, session?: ClientSession) {
    const day = await this.repository.days.findOne(
      { _id: `${owner}:${dayOf(at)}` },
      session ? { session } : {},
    );
    return { emails: day?.emails ?? 0 };
  }

  private between(owner: string, from: string, session?: ClientSession): Promise<EmailDay[]> {
    return this.repository.days
      .find({ owner, day: { $gte: from } }, { limit: 62, ...(session && { session }) })
      .toArray();
  }

  /** What protection looks at. */
  async lately(
    owner: string,
    at: Date,
    reviewed: Reviewed | undefined,
    session?: ClientSession,
  ): Promise<Counts> {
    const from = dayOf(new Date(at.getTime() - protection.days * dayMs));
    return countsSince(await this.between(owner, from, session), from, reviewed);
  }

  /** The same of several owners together, only on days after `after`. */
  async latelyOf(
    owners: readonly string[],
    at: Date,
    after: string | undefined,
    session?: ClientSession,
  ): Promise<Counts> {
    if (owners.length === 0) {
      return none;
    }
    const from = dayOf(new Date(at.getTime() - protection.days * dayMs));
    const [total] = await this.repository.days
      .aggregate<Counts>(
        [
          {
            $match: {
              owner: { $in: [...owners] },
              day: after && after >= from ? { $gt: after } : { $gte: from },
            },
          },
          {
            $group: {
              _id: null,
              emails: { $sum: '$emails' },
              bounced: { $sum: '$bounced' },
              complained: { $sum: '$complained' },
            },
          },
        ],
        session ? { session } : {},
      )
      .toArray();
    return total ?? none;
  }

  /** How many workspaces had a complaint lately. */
  async complainedWorkspaces(at: Date, since: string | undefined, session?: ClientSession) {
    const start = dayOf(new Date(at.getTime() - protection.days * dayMs));
    const owners = await this.repository.days.distinct(
      'owner',
      {
        owner: { $not: /^(?:platform$|source:)/ },
        day: { $gte: since && since > start ? since : start },
        complained: { $gt: 0 },
      },
      session ? { session } : {},
    );
    return owners.length;
  }

  /** Today's counts, to be set aside when support has looked into them. */
  async snapshot(owner: string, at: Date, session: ClientSession): Promise<Reviewed> {
    const day = dayOf(at);
    const today = await this.repository.days.findOne({ _id: `${owner}:${day}` }, { session });
    return {
      day,
      emails: today?.emails ?? 0,
      bounced: today?.bounced ?? 0,
      complained: today?.complained ?? 0,
    };
  }
}
