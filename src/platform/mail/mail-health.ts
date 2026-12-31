import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { describeError, Logger } from '../logging/logger.js';
import { type MailProblem, MailRecord } from './mail-record.js';

const reportEveryMs = 60_000;
const rememberMs = 15_000;

/**
 * Whether sign-in email gets through. Without it nobody can sign up, reset a password or join a
 * team, so it has its own health check, whatever becomes of any other email.
 */
@Injectable()
export class MailHealth implements OnApplicationBootstrap, OnModuleDestroy {
  private timer: NodeJS.Timeout | undefined;
  private remembered: { at: number; problems: Promise<MailProblem[]> } | undefined;

  constructor(
    private readonly record: MailRecord,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onApplicationBootstrap() {
    if (this.config.jobs.runner && this.config.mail.transport) {
      this.timer = setInterval(() => void this.report(), reportEveryMs);
      this.timer.unref();
    }
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  /** For a health check from outside: remembered briefly. */
  problems(now = Date.now()) {
    if (!this.remembered || now - this.remembered.at >= rememberMs) {
      const problems = this.record.signInProblems();
      this.remembered = { at: now, problems };
      problems.catch(() => {
        this.remembered = undefined;
      });
    }
    return this.remembered.problems;
  }

  /** One line a minute for each stream, a warning while it isn't getting through. */
  private async report() {
    try {
      for (const stream of ['account', 'security', 'notifications'] as const) {
        const problems = await this.record.problems(stream);
        const fields = { event: 'mail_health', outcome: stream, problems };
        if (problems.length > 0) {
          this.logger.warn(fields);
        } else {
          this.logger.info(fields);
        }
      }
    } catch (error) {
      this.logger.error({ event: 'mail_health_failed', ...describeError(error) });
    }
  }
}
