import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { describeError, Logger } from '../../platform/logging/logger.js';
import { Continuity } from '../../platform/safety/continuity.js';
import { AnalyticsRepository } from './analytics.repository.js';

const minuteMs = 60_000;
export const noteEveryMs = 5 * minuteMs;
/** Silence shorter than this is a deployment or a restart. */
const silenceMs = 15 * minuteMs;
/** Far more than a deployment stops counting within the longest time that visits are kept. */
const periodsKept = 400;

/**
 * When this deployment was counting visits, so that reports can tell days without visits from days
 * on which nobody looked. A server that counts says so every few minutes. One with analytics off,
 * an earlier release, and a server that is down say nothing, and that is what shows.
 *
 * One document for the whole deployment, which says nothing about any business or visitor.
 */
@Injectable()
export class CountingRecord implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly analytics: AnalyticsRepository,
    private readonly continuity: Continuity,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async onApplicationBootstrap() {
    if (!this.config.analytics.enabled || !this.config.safety.watch) {
      return;
    }
    await this.attempt();
    this.timer = setInterval(() => void this.attempt(), noteEveryMs);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private async attempt() {
    try {
      // While a restored database is put right, nothing is taken in.
      if (!(await this.continuity.locked())) {
        await this.note();
      }
    } catch (error) {
      this.logger.warn({ event: 'counting_not_noted', ...describeError(error) });
    }
  }

  /** Visits are being counted now: the latest period goes on, or after a silence another begins. */
  async note(now = new Date()) {
    const periods = { $ifNull: ['$periods', []] };
    const latest = { $max: '$periods.through' };
    const goesOn = { $gte: [latest, new Date(now.getTime() - silenceMs)] };
    await this.analytics.counting.updateOne(
      { _id: 'service' },
      [
        {
          $set: {
            periods: {
              $cond: [
                goesOn,
                {
                  $map: {
                    input: periods,
                    as: 'period',
                    in: {
                      from: '$$period.from',
                      through: {
                        $cond: [
                          { $eq: ['$$period.through', latest] },
                          { $max: ['$$period.through', now] },
                          '$$period.through',
                        ],
                      },
                    },
                  },
                },
                {
                  $slice: [
                    { $concatArrays: [periods, [{ from: now, through: now }]] },
                    -periodsKept,
                  ],
                },
              ],
            },
          },
        },
      ],
      { upsert: true },
    );
  }

  /** The periods, oldest first. The latest goes on until now if it was noted lately. */
  async periods(now = new Date()) {
    const record = await this.analytics.counting.findOne({ _id: 'service' });
    return (record?.periods ?? []).map(({ from, through }) => ({
      from,
      to: now.getTime() - through.getTime() <= silenceMs && now > through ? now : through,
    }));
  }
}
