import { Inject, Injectable } from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { Continuity } from '../safety/continuity.js';
import { MailCapacity, type ProviderUsage } from './mail-capacity.js';
import { MailRecord } from './mail-record.js';
import type { MailStream } from './mail.repository.js';

/** Where one kind of email goes out: a provider, an account with it, and the address it's from. */
export type MailRoute = {
  transport: 'mailpit' | 'resend' | undefined;
  sender: { email: string; name: string | undefined } | undefined;
  mailpitUrl: string | undefined;
  resendApiKey: string | undefined;
};

/** The codes Resend documents. Any other is logged by its status alone. */
const resendErrorCodes = new Set([
  'validation_error',
  'invalid_from_address',
  'invalid_access',
  'invalid_attachment',
  'invalid_parameter',
  'invalid_permission',
  'invalid_region',
  'missing_required_field',
  'missing_required_parameter',
  'missing_api_key',
  'invalid_api_key',
  'restricted_api_key',
  'suspended_api_key',
  'email_above_quota',
  'rate_limit_exceeded',
  'daily_quota_exceeded',
  'monthly_quota_exceeded',
  'invalid_idempotency_key',
  'invalid_idempotent_request',
  'concurrent_idempotent_requests',
  'not_found',
  'method_not_allowed',
  'application_error',
  'internal_server_error',
  'service_unavailable',
]);

const quotaCodes: ReadonlySet<string> = new Set([
  'daily_quota_exceeded',
  'monthly_quota_exceeded',
  'email_above_quota',
]);
/** Said of one request, and only with a status that means so. */
const requestCodes: ReadonlySet<string> = new Set([
  'validation_error',
  'invalid_attachment',
  'invalid_parameter',
  'missing_required_field',
  'missing_required_parameter',
  'invalid_idempotency_key',
  'invalid_idempotent_request',
]);
const requestStatuses: ReadonlySet<number> = new Set([400, 409, 422]);

/**
 * What a refusal is about. Only `email` says anything about one email, and only a documented
 * answer counts as that: whatever isn't recognised is taken to be about the account, so nobody's
 * address is blamed for it, and nothing is given up on.
 */
export type MailErrorScope = 'email' | 'account' | 'quota' | 'rate' | 'service';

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

  get scope(): MailErrorScope {
    const { transport, reason, status = 0, code = '' } = this.details;
    if (reason !== 'rejected' || status >= 500 || code === 'concurrent_idempotent_requests') {
      return 'service';
    }
    if (quotaCodes.has(code)) {
      return 'quota';
    }
    if (status === 429) {
      return 'rate';
    }
    // The local stand-in names no codes: it only ever refuses what is wrong with an email.
    return requestStatuses.has(status) && (transport === 'mailpit' || requestCodes.has(code))
      ? 'email'
      : 'account';
  }

  /** Whether trying again later could succeed. */
  get retryable() {
    return this.scope !== 'email';
  }
}

/** The provider account has no room for this kind of email until then. Nothing was sent. */
export class MailWaits extends Error {
  constructor(readonly until: Date) {
    super('There is no room for this email yet.');
    this.name = 'MailWaits';
  }
}

const used = (value: string | null) => {
  const count = value !== null && /^\d{1,9}$/.test(value) ? Number(value) : undefined;
  return count;
};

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
export const sendMail = async (
  route: MailRoute,
  mail: Mail,
): Promise<{ messageId?: string; usage: ProviderUsage }> => {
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
    const daily = used(response.headers.get('x-resend-daily-quota'));
    const monthly = used(response.headers.get('x-resend-monthly-quota'));
    return {
      ...(typeof id === 'string' && id.length <= 200 && { messageId: id }),
      usage: {
        ...(daily !== undefined && { daily }),
        ...(monthly !== undefined && { monthly }),
      },
    };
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
    private readonly capacity: MailCapacity,
    private readonly continuity: Continuity,
  ) {}

  get configured() {
    return Boolean(this.config.mail.transport && this.config.mail.sender);
  }

  /**
   * Sends one email of a stream. Throws `MailWaits` when the account has no room for it; sign-in
   * email never waits. What became of it is counted, so a failing stream is noticed.
   */
  async send(stream: Exclude<MailStream, 'confirmations'>, mail: Mail) {
    const now = new Date();
    // Only a real account has a quota. The local stand-in takes everything.
    const waits = stream !== 'account' && this.config.mail.transport === 'resend';
    const until = waits ? await this.capacity.take(stream, now) : null;
    if (until) {
      throw new MailWaits(until);
    }
    const { deployment } = this.continuity;
    try {
      const { messageId, usage } = await sendMail(this.config.mail, {
        ...mail,
        tags: { ...mail.tags, ...(deployment && { deployment }) },
      });
      await this.settle(waits, stream, true, now);
      await this.record.accepted(stream);
      await this.capacity.observe(usage, now);
      return { ...(messageId && { messageId }) };
    } catch (error) {
      if (error instanceof MailDeliveryError) {
        await this.settle(waits, stream, error.uncertain && !error.neverArrived, now);
        await this.record.failed(stream, error);
        if (error.scope === 'quota') {
          await this.capacity.exhausted(
            error.details.code === 'monthly_quota_exceeded' ? 'monthly' : 'daily',
            now,
          );
        }
      }
      throw error;
    }
  }

  /** Counts what didn't take its place beforehand, and gives back a place that wasn't used. */
  private async settle(taken: boolean, stream: MailStream, went: boolean, now: Date) {
    if (went !== taken) {
      await this.record.quietly(() => this.capacity.count(stream, now, undefined, went ? 1 : -1));
    }
  }
}
