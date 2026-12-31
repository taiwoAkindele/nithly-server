import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { crossTenant } from '../../platform/access/scopes.js';
import { describeError, Logger } from '../../platform/logging/logger.js';
import { Continuity } from '../../platform/safety/continuity.js';
import { EmailDays } from './email-days.js';
import { EmailPolicy } from './email-policy.js';
import { EmailOutlet } from './email-outlet.js';
import { dayMs, hourMs, platformOwner } from './email-time.js';
import { MessagingRepository } from './messaging.repository.js';

/**
 * `unverified`: this may be a restored backup, and the ledger that would say so doesn't answer,
 * so nothing is sent.
 * `unreported`: the provider accepts emails, and what it says of them doesn't arrive, so nothing
 * would stop them if they did harm. `unconfirmed`: emails of the last day that may or may not
 * have been sent. `held`: some workspace or workflow is, which needs a person but isn't a fault of
 * the service.
 */
export type EmailProblem =
  | 'unverified'
  | 'paused'
  | 'refused'
  | 'quota'
  | 'nearly_full'
  | 'stuck'
  | 'unreported'
  | 'unconfirmed'
  | 'held';

const reportEveryMs = 60_000;
const rememberMs = 15_000;
/** An email begun this long ago, with nobody working on it. */
const stuckAfterMs = 2 * hourMs;
/** The provider reports within minutes that it sent an email. */
const unreportedAfterMs = hourMs;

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
    private readonly outlet: EmailOutlet,
    private readonly continuity: Continuity,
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
    const limits = this.policy.limits(settings);
    const across = crossTenant('email_health');
    const [{ daily, monthly }, lately, held, stuck, unconfirmed] = await Promise.all([
      this.outlet.capacity(limits, now),
      this.days.lately(platformOwner, now, settings.reviewed),
      this.repository
        .workspaces(across)
        .countDocuments(
          { $or: [{ 'hold.at': { $exists: true } }, { sourceHeldAt: { $exists: true } }] },
          { limit: 1_000 },
        ),
      this.repository
        .messages(across)
        .countDocuments(
          { status: 'sending', updatedAt: { $lt: new Date(now.getTime() - stuckAfterMs) } },
          { limit: 1_000 },
        ),
      this.repository
        .messages(across)
        .countDocuments(
          { status: 'unconfirmed', updatedAt: { $gt: new Date(now.getTime() - dayMs) } },
          { limit: 1_000 },
        ),
    ]);
    const { unreportedSince } = settings;
    const problems: EmailProblem[] = [
      ...(this.continuity.trusted ? [] : (['unverified'] as const)),
      ...(settings.paused ? (['paused'] as const) : []),
      ...(settings.refused ? (['refused'] as const) : []),
      ...(settings.quotaUntil && settings.quotaUntil > now ? (['quota'] as const) : []),
      ...(daily.used >= daily.limit * 0.8 || monthly.used >= monthly.limit * 0.8
        ? (['nearly_full'] as const)
        : []),
      ...(stuck > 0 ? (['stuck'] as const) : []),
      ...(unreportedSince && now.getTime() - unreportedSince.getTime() > unreportedAfterMs
        ? (['unreported'] as const)
        : []),
      ...(unconfirmed > 0 ? (['unconfirmed'] as const) : []),
      ...(held > 0 ? (['held'] as const) : []),
    ];
    return {
      today: daily.used,
      lately,
      held,
      stuck,
      unconfirmed,
      // Nothing is wrong with what nobody has turned on yet.
      problems: this.policy.started(settings) ? problems : [],
    };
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
      const { today, lately, held, stuck, unconfirmed, problems } = await this.read();
      const fields = {
        event: 'email_health',
        emails: today,
        bounced: lately.bounced,
        complained: lately.complained,
        held,
        stalled: stuck,
        unconfirmed,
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
