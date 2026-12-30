import { createHmac, timingSafeEqual } from 'node:crypto';

const toleranceMs = 5 * 60_000;

export type SignedHeaders = {
  id: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
};

/**
 * Resend signs its webhooks through Svix. This is the check Svix documents for doing without its
 * library: an HMAC-SHA256 of the ID, the time and the exact bytes received, compared in constant
 * time, with old or future times refused so a captured request can't be sent again later.
 * https://docs.svix.com/receiving/verifying-payloads/how-manual
 */
export const signedBy = (
  secrets: readonly string[],
  { id, timestamp, signature }: SignedHeaders,
  body: Buffer,
  now = Date.now(),
) => {
  if (!id || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) {
    return false;
  }
  if (Math.abs(now - Number(timestamp) * 1_000) > toleranceMs) {
    return false;
  }
  const given = signature
    .split(' ')
    .filter((part) => part.startsWith('v1,'))
    .map((part) => Buffer.from(part.slice(3), 'base64'));
  return secrets.some((secret) => {
    const expected = createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64'))
      .update(`${id}.${timestamp}.`)
      .update(body)
      .digest();
    return given.some((one) => one.length === expected.length && timingSafeEqual(one, expected));
  });
};
