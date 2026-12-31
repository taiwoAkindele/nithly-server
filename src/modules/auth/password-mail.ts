import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import { ApiException } from '../../common/http.js';
import { type Config, CONFIG } from '../../config/config.js';
import { MailDeliveryError, Mailer } from '../../platform/mail/mail.js';

export { MailDeliveryError };

const retryDelaysMs = [400, 1_200];

@Injectable()
export class PasswordMail {
  constructor(
    @Inject(CONFIG) private readonly config: Config,
    private readonly mailer: Mailer,
  ) {}

  requireConfigured() {
    if (
      !this.config.mail.transport ||
      !this.config.mail.sender ||
      !this.config.identity.codeSecret
    ) {
      throw new ApiException(503, 'unavailable', 'Account email is unavailable. Try again later.');
    }
    return { secret: this.config.identity.codeSecret, sender: this.config.mail.sender };
  }

  async sendResetLink(to: string, link: string) {
    const text = `Open this link to reset your Nithly password:\n\n${link}\n\nThe link expires in 10 minutes and can be used once. If you did not request it, you can ignore this email.`;
    await this.send(to, 'Reset your Nithly password', text);
  }

  async sendRegistrationLink(to: string, link: string) {
    const text = `Open this link to verify your email and set your Nithly password:\n\n${link}\n\nThe link expires in 10 minutes and can be used once. If you did not request it, you can ignore this email.`;
    await this.send(to, 'Finish signing up for Nithly', text);
  }

  async sendVerificationLink(to: string, link: string) {
    const text = `Open this link to verify your email address for Nithly:\n\n${link}\n\nSign in to the account that received this email and confirm your address. The link expires in 10 minutes and can be used once. If you did not request it, you can ignore this email.`;
    await this.send(to, 'Verify your Nithly email address', text);
  }

  async sendExistingAccountSignIn(to: string, link: string) {
    const text = `You already have a Nithly account. Sign in or use Forgot password if you need a new password.\n\n${link}\n\nIf you did not request this email, you can ignore it.`;
    await this.send(to, 'Continue to your Nithly account', text);
  }

  async sendInvitation(to: string, organization: string, url: string) {
    const text = `You've been invited to join ${organization} on Nithly.\n\nOpen this link to accept or reject the invitation:\n${url}\n\nIf you weren't expecting this invitation, you can ignore this email.`;
    await this.send(to, 'You are invited to join a Nithly team', text, 'security');
  }

  private async send(
    to: string,
    subject: string,
    text: string,
    stream: 'account' | 'security' = 'account',
  ) {
    this.requireConfigured();
    const mail = { to, subject, text, idempotencyKey: randomUUID() };
    // Someone is waiting to sign in, and every kind of email shares the provider's limit: a
    // refusal that passes in a moment is tried again while they wait. A timeout isn't.
    for (const delay of retryDelaysMs) {
      try {
        await this.mailer.send(stream, mail);
        return;
      } catch (error) {
        const passing =
          error instanceof MailDeliveryError &&
          (error.scope === 'rate' || error.scope === 'service') &&
          !error.uncertain;
        if (!passing) {
          throw error;
        }
        await sleep(delay);
      }
    }
    await this.mailer.send(stream, mail);
  }
}
