import { Webhook, WebhookVerificationError } from 'svix';

export type SignedHeaders = {
  id: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
};

/**
 * Resend signs its webhooks through Svix, and Svix's own library checks them: the ID, the time
 * and the exact bytes received, within five minutes of now, so a captured request can't be sent
 * again later. Only its headers are passed on. While a secret is replaced, either may have signed.
 */
export const signedBy = (
  secrets: readonly string[],
  { id, timestamp, signature }: SignedHeaders,
  body: Buffer,
) => {
  if (!id || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) {
    return false;
  }
  const headers = { 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': signature };
  return secrets.some((secret) => {
    try {
      new Webhook(secret).verify(body, headers);
      return true;
    } catch (error) {
      if (error instanceof WebhookVerificationError) {
        return false;
      }
      throw error;
    }
  });
};
