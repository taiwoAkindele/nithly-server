import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { arrivalContext, type ArrivalContext } from '@nithly/contracts';
import { z } from 'zod';

/**
 * Each page view of a form gets an attempt token: the form, the version shown, when it was
 * issued and a random nonce, signed by the server. A retry of the same attempt (a double click,
 * a resend after a network drop) sends the same token, so it is the submission's idempotency key.
 *
 * One lifetime governs both expiry and the grace for replaced versions: a token lasts 24 hours,
 * and a version replaced by a newer one is still accepted for tokens issued before it was
 * replaced. So a page left open on the old version works for at most 24 hours.
 */
export const attemptLifetimeMs = 24 * 60 * 60_000;
/** Allowance for clocks between servers. */
const clockSkewMs = 60_000;

const claims = z.strictObject({
  /** Form id. */
  f: z.string().min(1).max(64),
  /** Version id. */
  v: z.string().min(1).max(64),
  /** Issued at, in milliseconds. */
  i: z.number().int().positive(),
  /** Random nonce. */
  n: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  /**
   * How the page was reached (campaign tags and the referring site), when arrival context is
   * on. Sealed here so nobody can change it before the submission; read only as attribution.
   */
  c: arrivalContext.optional(),
});

export type Attempt = {
  formId: string;
  versionId: string;
  issuedAt: Date;
  nonce: string;
  context?: ArrivalContext;
};
/**
 * Long enough for a token carrying a full arrival context: five tags of 100 characters, at up to
 * four bytes each in some scripts. A token over it is refused, and the form with it.
 */
const tokenLimit = 4_096;

const sign = (secret: Buffer, payload: string) =>
  createHmac('sha256', secret).update(`attempt.v1.${payload}`).digest();

export const issueAttempt = (
  secretHex: string,
  formId: string,
  versionId: string,
  now = new Date(),
  context?: ArrivalContext,
) => {
  const payload = Buffer.from(
    JSON.stringify({
      f: formId,
      v: versionId,
      i: now.getTime(),
      n: randomBytes(16).toString('base64url'),
      ...(context && { c: context }),
    }),
  ).toString('base64url');
  return `${payload}.${sign(Buffer.from(secretHex, 'hex'), payload).toString('base64url')}`;
};

export type AttemptCheck =
  { ok: true; attempt: Attempt } | { ok: false; reason: 'invalid' | 'expired' };

export const readAttempt = (secretHex: string, token: unknown, now = new Date()): AttemptCheck => {
  if (typeof token !== 'string' || token.length > tokenLimit) {
    return { ok: false, reason: 'invalid' };
  }
  const [payload, mac, extra] = token.split('.');
  if (!payload || !mac || extra !== undefined) {
    return { ok: false, reason: 'invalid' };
  }
  const expected = sign(Buffer.from(secretHex, 'hex'), payload);
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: 'invalid' };
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  const parsed = claims.safeParse(decoded);
  if (!parsed.success) {
    return { ok: false, reason: 'invalid' };
  }
  const { f, v, i, n, c } = parsed.data;
  const age = now.getTime() - i;
  if (age < -clockSkewMs) {
    return { ok: false, reason: 'invalid' };
  }
  if (age > attemptLifetimeMs) {
    return { ok: false, reason: 'expired' };
  }
  return {
    ok: true,
    attempt: { formId: f, versionId: v, issuedAt: new Date(i), nonce: n, ...(c && { context: c }) },
  };
};
