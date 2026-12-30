import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { crossTenant } from '../../platform/access/scopes.js';
import { describeError, Logger } from '../../platform/logging/logger.js';
import { EmailDays } from './email-days.js';
import { EmailPolicy } from './email-policy.js';
import { hourMs, platformOwner } from './email-time.js';
import { MessagingRepository } from './messaging.repository.js';

/** `held`: some workspace is, which needs a person but isn't a fault of the service. */
export type EmailProblem = 'paused' | 'refused' | 'quota' | 'nearly_full' | 'stuck' | 'held';

const reportEveryMs = 60_000;
const rememberMs = 15_000;
/** An email begun this long ago, with nobody working on it. */
const stuckAfterMs = 2 * hourMs;

/**
 * The state of email from businesses. Processes that run jobs write it to the log once a minute
 * as `email_health`, a warning when something is wrong, so one alert covers all of it.
 */
@Injectable()
export class EmailHealth implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | undefined;
  private remembered: { at: number; problems: Promise<EmailProblem[]> } | undefined;

  constructor(
    private readonly repository: MessagingRepository,
    private readonly policy: EmailPolicy,
    private readonly days: EmailDays,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onApplicationBootstrap() {
    if (this.config.jobs.runner && this.policy.configured) {
      this.timer = setInterval(() => void this.report(), reportEveryMs);
      this.timer.unref();
    }
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  async read(now = new Date()) {
    const settings = await this.policy.settings();
    const limits = this.policy.limits({ settings, workspace: null }, now);
    const across = crossTenant('email_health');
    const [today, month, lately, held, stuck] = await Promise.all([
      this.days.on(platformOwner, now),
      this.days.inMonth(now),
      this.days.lately(platformOwner, now, settings.reviewed),
      this.repository
        .workspaces(across)
        .countDocuments({ hold: { $exists: true } }, { limit: 1_000 }),
      this.repository
        .messages(across)
        .countDocuments(
          { status: 'sending', updatedAt: { $lt: new Date(now.getTime() - stuckAfterMs) } },
          { limit: 1_000 },
        ),
    ]);
    const problems: EmailProblem[] = [
      ...(settings.paused ? (['paused'] as const) : []),
      ...(settings.refused ? (['refused'] as const) : []),
      ...(settings.quotaUntil && settings.quotaUntil > now ? (['quota'] as const) : []),
      ...(today.all >= limits.daily * 0.8 || month >= limits.monthly * 0.8
        ? (['nearly_full'] as const)
        : []),
      ...(stuck > 0 ? (['stuck'] as const) : []),
      ...(held > 0 ? (['held'] as const) : []),
    ];
    return { today: today.all, month, lately, held, stuck, problems };
  }

  /** For a health check from outside: remembered briefly. Nothing is wrong while it is off. */
  problems(now = Date.now()): Promise<EmailProblem[]> {
    if (!this.policy.configured) {
      return Promise.resolve([]);
    }
    if (!this.remembered || now - this.remembered.at >= rememberMs) {
      const problems = this.read().then((health) => health.problems);
      this.remembered = { at: now, problems };
      problems.catch(() => {
        this.remembered = undefined;
      });
    }
    return this.remembered.problems;
  }

  private async report() {
    try {
      const { today, lately, held, stuck, problems } = await this.read();
      const fields = {
        event: 'email_health',
        emails: today,
        bounced: lately.bounced,
        complained: lately.complained,
        held,
        stalled: stuck,
        problems,
      };
      if (problems.length > 0) {
        this.logger.warn(fields);
      } else {
        this.logger.info(fields);
      }
    } catch (error) {
      this.logger.error({ event: 'email_health_failed', ...describeError(error) });
    }
  }
}
