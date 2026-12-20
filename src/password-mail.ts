import { Inject, Injectable } from '@nestjs/common';
import { CONFIG, type Config } from './config.js';
import { ApiException } from './http.js';

const resendErrorCodes = new Set([
  'validation_error',
  'invalid_from_address',
  'missing_api_key',
  'invalid_api_key',
  'restricted_api_key',
  'suspended_api_key',
  'rate_limit_exceeded',
  'daily_quota_exceeded',
  'monthly_quota_exceeded',
]);

const connectionErrorCodes = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

export class MailDeliveryError extends Error {
  constructor(
    readonly details: {
      transport: 'mailpit' | 'resend';
      reason: 'rejected' | 'timeout' | 'network';
      status?: number;
      code?: string;
    },
  ) {
    super('Account email delivery failed.');
  }
}

@Injectable()
export class PasswordMail {
  constructor(@Inject(CONFIG) private readonly config: Config) {}

  requireConfigured() {
    if (!this.config.AUTH_MAIL_TRANSPORT || !this.config.sender || !this.config.AUTH_CODE_SECRET) {
      throw new ApiException(503, 'unavailable', 'Account email is unavailable. Try again later.');
    }
    return { secret: this.config.AUTH_CODE_SECRET, sender: this.config.sender };
  }

  async sendResetLink(to: string, link: string) {
    const text = `Open this link to reset your Nithly password:\n\n${link}\n\nThe link expires in 10 minutes and can be used once. If you did not request it, you can ignore this email.`;
    await this.send(to, 'Reset your Nithly password', text);
  }

  async sendRegistrationLink(to: string, link: string) {
    const text = `Open this link to verify your email and set your Nithly password:\n\n${link}\n\nThe link expires in 10 minutes and can be used once. If you did not request it, you can ignore this email.`;
    await this.send(to, 'Finish signing up for Nithly', text);
  }

  async sendExistingAccountSignIn(to: string, link: string) {
    const text = `You already have a Nithly account. Sign in or use Forgot password if you need a new password.\n\n${link}\n\nIf you did not request this email, you can ignore it.`;
    await this.send(to, 'Continue to your Nithly account', text);
  }

  async sendInvitation(to: string, organization: string, url: string) {
    const text = `You've been invited to join ${organization} on Nithly.\n\nOpen this link and sign in with the email address that received this invitation:\n${url}\n\nIf you weren't expecting this invitation, you can ignore this email.`;
    await this.send(to, 'You are invited to join a Nithly team', text);
  }

  private async send(to: string, subject: string, text: string) {
    const { sender } = this.requireConfigured();
    const resend = this.config.AUTH_MAIL_TRANSPORT === 'resend';
    const transport = resend ? 'resend' : 'mailpit';
    const response = await fetch(
      resend
        ? 'https://api.resend.com/emails'
        : new URL('/api/v1/send', this.config.AUTH_MAILPIT_URL),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(resend && { Authorization: `Bearer ${this.config.RESEND_API_KEY}` }),
        },
        body: JSON.stringify(
          resend
            ? {
                from: sender.name ? `${sender.name} <${sender.email}>` : sender.email,
                to: [to],
                subject,
                text,
              }
            : {
                From: { Email: sender.email, ...(sender.name && { Name: sender.name }) },
                To: [{ Email: to }],
                Subject: subject,
                Text: text,
              },
        ),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      },
    ).catch((error: unknown) => {
      const cause = error instanceof Error ? error.cause : undefined;
      const code =
        cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string'
          ? cause.code
          : undefined;
      throw new MailDeliveryError({
        transport,
        reason: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network',
        ...(code && connectionErrorCodes.has(code) && { code }),
      });
    });
    if (response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return;
    }

    const status = response.status;
    const payload: unknown = resend ? await response.json().catch(() => null) : null;
    if (!resend) {
      await response.body?.cancel().catch(() => undefined);
    }
    const code =
      payload &&
      typeof payload === 'object' &&
      'name' in payload &&
      typeof payload.name === 'string'
        ? payload.name
        : undefined;
    throw new MailDeliveryError({
      transport,
      reason: 'rejected',
      status,
      ...(code && resendErrorCodes.has(code) && { code }),
    });
  }
}
