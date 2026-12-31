import { createHmac } from 'node:crypto';

/**
 * A digest as the ledger keeps it: keyed with LEDGER_SECRET, which is in neither database, so
 * whoever holds the ledger can't find out whose it is by trying likely addresses.
 */
export const ledgerDigest = (secret: string, purpose: string, value: string) =>
  createHmac('sha256', Buffer.from(secret, 'hex')).update(`${purpose}:${value}`).digest('hex');

/** Tells secrets apart without giving them away, so a lost one is noticed. */
export const ledgerKeyId = (secret: string) =>
  ledgerDigest(secret, 'key', 'identifier').slice(0, 16);
