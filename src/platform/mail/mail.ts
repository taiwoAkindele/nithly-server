import { Inject, Injectable } from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';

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
  'invalid_idempotency_key',
  'invalid_idempotent_request',
  'concurrent_idempotent_requests',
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
    super('Email delivery failed.');
  }

  /** How a failed delivery is logged: the provider, a reason code, its status and error code. */
  get logFields() {
    const { transport, reason, status, code } = this.details;
    return {
      outcome: transport,
      reason,
      ...(status !== undefined && { status }),
      ...(code !== undefined && { errorCode: code }),
    };
  }

  /** Whether the provider may have accepted it: a timeout or a dropped connection. */
  get uncertain() {
    return this.details.reason !== 'rejected';
  }

  /** Whether trying again later could succeed. */
  get retryable() {
    const { reason, status } = this.details;
    return reason !== 'rejected' || status === 429 || (status !== undefined && status >= 500);
  }
}

export type Mail = {
  to: string;
  subject: string;
  text: string;
  /**
   * The same key for every attempt at one email. Resend ignores a repeat for 24 hours, so a
   * retry after an uncertain outcome doesn't send it twice. Mailpit ignores the key.
   */
  idempotencyKey?: string;
};

/** Sends one email through the configured provider. Used by account email and notifications. */
@Injectable()
export class Mailer {
  constructor(@Inject(CONFIG) private readonly config: Config) {}

  get configured() {
    return Boolean(this.config.mail.transport && this.config.mail.sender);
  }

  async send({ to, subject, text, idempotencyKey }: Mail): Promise<{ messageId?: string }> {
    const sender = this.config.mail.sender;
    if (!this.config.mail.transport || !sender) {
      throw new Error('Email is not configured.');
    }
    const resend = this.config.mail.transport === 'resend';
    const transport = resend ? 'resend' : 'mailpit';
    const response = await fetch(
      resend
        ? 'https://api.resend.com/emails'
        : new URL('/api/v1/send', this.config.mail.mailpitUrl),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(resend && { Authorization: `Bearer ${this.config.mail.resendApiKey}` }),
          ...(resend && idempotencyKey && { 'Idempotency-Key': idempotencyKey }),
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

    const payload: unknown = await response.json().catch(() => null);
    if (response.ok) {
      const id =
        payload && typeof payload === 'object'
          ? ('id' in payload && payload.id) || ('ID' in payload && payload.ID)
          : undefined;
      return typeof id === 'string' && id.length <= 200 ? { messageId: id } : {};
    }
    const code =
      resend &&
      payload &&
      typeof payload === 'object' &&
      'name' in payload &&
      typeof payload.name === 'string'
        ? payload.name
        : undefined;
    throw new MailDeliveryError({
      transport,
      reason: 'rejected',
      status: response.status,
      ...(code && resendErrorCodes.has(code) && { code }),
    });
  }
}
