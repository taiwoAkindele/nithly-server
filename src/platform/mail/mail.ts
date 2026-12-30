import { Inject, Injectable } from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { MailRecord } from './mail-record.js';
import type { MailStream } from './mail.repository.js';

/** Where one kind of email goes out: a provider, an account with it, and the address it's from. */
export type MailRoute = {
  transport: 'mailpit' | 'resend' | undefined;
  sender: { email: string; name: string | undefined } | undefined;
  mailpitUrl: string | undefined;
  resendApiKey: string | undefined;
};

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

  /** Whether it can't have reached the provider: the connection was never made. */
  get neverArrived() {
    const { reason, code } = this.details;
    return (
      reason === 'network' && code !== undefined && code !== 'ECONNRESET' && code !== 'ETIMEDOUT'
    );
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
  /** The name shown as the sender, instead of the route's own. Never the address. */
  fromName?: string;
  replyTo?: string;
  headers?: Readonly<Record<string, string>>;
  /** Codes the provider returns with what it reports about this email. Never personal data. */
  tags?: Readonly<Record<string, string>>;
};

/** A name as a mail header may carry it, quoted, with nothing that could end it early. */
const mailbox = (email: string, name: string | undefined) => {
  // eslint-disable-next-line no-control-regex
  const safe = name?.replace(/[\u0000-\u001f\u007f"\\<>]/g, ' ').trim();
  return safe ? `"${safe}" <${email}>` : email;
};

/** What the providers have in common: one email, through one route. */
export const sendMail = async (route: MailRoute, mail: Mail): Promise<{ messageId?: string }> => {
  const { transport, sender } = route;
  if (!transport || !sender) {
    throw new Error('Email is not configured.');
  }
  const resend = transport === 'resend';
  const { to, subject, text, idempotencyKey, replyTo, headers, tags } = mail;
  const fromName = mail.fromName ?? sender.name;
  const response = await fetch(
    resend ? 'https://api.resend.com/emails' : new URL('/api/v1/send', route.mailpitUrl),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(resend && { Authorization: `Bearer ${route.resendApiKey}` }),
        ...(resend && idempotencyKey && { 'Idempotency-Key': idempotencyKey }),
      },
      body: JSON.stringify(
        resend
          ? {
              from: mailbox(sender.email, fromName),
              to: [to],
              subject,
              text,
              ...(replyTo && { reply_to: replyTo }),
              ...(headers && { headers }),
              ...(tags && {
                tags: Object.entries(tags).map(([name, value]) => ({ name, value })),
              }),
            }
          : {
              From: { Email: sender.email, ...(fromName && { Name: fromName }) },
              To: [{ Email: to }],
              Subject: subject,
              Text: text,
              ...(replyTo && { ReplyTo: [{ Email: replyTo }] }),
              ...(headers && { Headers: headers }),
              ...(tags && { Tags: Object.values(tags) }),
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
};

/** Sends one email through the configured provider. Used by account email and notifications. */
@Injectable()
export class Mailer {
  constructor(
    @Inject(CONFIG) private readonly config: Config,
    private readonly record: MailRecord,
  ) {}

  get configured() {
    return Boolean(this.config.mail.transport && this.config.mail.sender);
  }

  /** What became of it is counted for its stream, so a failing one is noticed. */
  async send(stream: MailStream, mail: Mail) {
    try {
      const sent = await sendMail(this.config.mail, mail);
      await this.record.accepted(stream);
      return sent;
    } catch (error) {
      if (error instanceof MailDeliveryError) {
        await this.record.failed(stream, error);
      }
      throw error;
    }
  }
}
