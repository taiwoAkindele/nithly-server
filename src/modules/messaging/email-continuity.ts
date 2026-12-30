import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { Database } from '../../database/database.js';
import { crossTenant } from '../../platform/access/scopes.js';
import { describeError, Logger } from '../../platform/logging/logger.js';
import { limitsOf } from './email-limits.js';
import { minuteMs } from './email-time.js';
import {
  type Doubt,
  type EmailSettings,
  MessagingRepository,
  settingsId,
} from './messaging.repository.js';

/** Two servers' clocks, and a read that began before the latest look was written. */
const slackMs = 5 * minuteMs;

/**
 * Notices a restored backup without being told. A database put back to an earlier time has
 * forgotten who was emailed, who asked to stop and what was turned off, and would send again.
 *
 * While servers run they write down, every minute, which database this is and that they saw it.
 * A backup brings back an old note. Emails go only while the note is recent, about this database,
 * and no older than one this process has seen; otherwise all of them wait until support says
 * whether it was restored. The check is part of the transaction that lets each email go, so a
 * server that starts on a restored database can't send even one first.
 */
@Injectable()
export class EmailContinuity implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | undefined;
  private checkedAt = 0;
  private checking: Promise<void> | undefined;
  private seen: { database: string; at: Date } | undefined;

  constructor(
    private readonly repository: MessagingRepository,
    private readonly db: Database,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onApplicationBootstrap() {
    const { transport, sender } = this.config.customerEmail;
    if (this.config.jobs.runner && transport && sender) {
      const look = () =>
        this.look().catch((error: unknown) =>
          this.logger.error({ event: 'email_continuity_failed', ...describeError(error) }),
        );
      void look();
      this.timer = setInterval(() => void look(), minuteMs);
      this.timer.unref();
    }
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** The settings' own identifier in this database: made anew by a restore that rewrites it. */
  private async database() {
    const [found] = await this.db.db
      .listCollections({ name: 'email_settings' }, { nameOnly: false })
      .toArray();
    const id = found && 'info' in found ? found.info?.uuid : undefined;
    return id?.toString() ?? null;
  }

  private doubt(
    { watch }: Pick<EmailSettings, 'watch'>,
    unattendedMs: number,
    now: Date,
  ): Doubt | null {
    if (!watch) {
      return this.seen ? 'earlier_data' : null;
    }
    if (this.seen && watch.at.getTime() < this.seen.at.getTime() - slackMs) {
      return 'earlier_data';
    }
    return now.getTime() - watch.at.getTime() > unattendedMs ? 'unattended' : null;
  }

  /** Whether an email may go, by the settings its own transaction read. */
  holds(settings: EmailSettings, now: Date) {
    return (
      settings.watch !== undefined &&
      settings.watch.database === this.seen?.database &&
      !settings.unverified &&
      this.doubt(settings, this.unattendedMs(settings), now) === null
    );
  }

  private unattendedMs(settings: EmailSettings) {
    const { limits, perSecond } = this.config.customerEmail;
    return limitsOf(settings, { ...limits, perSecond })['unattended-minutes'] * minuteMs;
  }

  /** Looks now if nobody did in the last minute. */
  async recent() {
    if (Date.now() - this.checkedAt >= minuteMs) {
      await this.look();
    }
  }

  /** Looks at which database this is, and writes down that it is still the same one. */
  look() {
    this.checking ??= this.check().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  private async check(now = new Date()) {
    const { settings } = this.repository;
    const before = await settings.findOne({ _id: settingsId });
    if (before?.unverified) {
      this.checkedAt = Date.now();
      return;
    }
    const database = await this.database();
    const known = before ?? { _id: settingsId, access: 'selected' as const };
    const why: Doubt | null =
      before?.watch && database !== before.watch.database
        ? 'other_database'
        : (this.doubt(known, this.unattendedMs(known), now) ??
          // Emails went from here, and yet nobody ever looked after it.
          (!before?.watch && (await this.sentBefore()) ? 'earlier_data' : null));
    if (why) {
      await settings.updateOne(
        { _id: settingsId, unverified: { $exists: false } },
        { $set: { unverified: { why, at: now } }, $setOnInsert: { access: 'selected' } },
        { upsert: !before },
      );
      this.logger.warn({ event: 'email_alert', outcome: 'database_unverified', reason: why });
      this.checkedAt = Date.now();
      return;
    }
    await this.note(now, before?.watch?.at ?? null);
    this.checkedAt = Date.now();
  }

  /** Writes the note, unless someone else did since it was read. */
  private async note(now: Date, read: Date | null) {
    const { settings } = this.repository;
    if (read === null) {
      // The collection has to be there to have an identifier.
      await settings.updateOne(
        { _id: settingsId },
        { $setOnInsert: { access: 'selected' } },
        { upsert: true },
      );
    }
    const database = await this.database();
    if (!database) {
      throw new Error('The settings collection has no identifier.');
    }
    await settings.updateOne(
      {
        _id: settingsId,
        unverified: { $exists: false },
        ...(read ? { 'watch.at': read } : { watch: { $exists: false } }),
      },
      { $set: { watch: { database, at: now } } },
    );
    const after = await settings.findOne({ _id: settingsId });
    if (after?.watch && !after.unverified && after.watch.database === database) {
      this.seen = { database, at: after.watch.at };
    }
  }

  private async sentBefore() {
    const sender = await this.repository
      .workspaces(crossTenant('email_continuity'))
      .findOne({ firstSentAt: { $exists: true } }, { projection: { _id: 1 } });
    return sender !== null;
  }

  /** Support says that this is the database to go on with. */
  async accept(settings: EmailSettings, now: Date): Promise<EmailSettings> {
    const database = await this.database();
    const { unverified: _unverified, ...rest } = settings;
    void _unverified;
    return { ...rest, ...(database && { watch: { database, at: now } }) };
  }
}
