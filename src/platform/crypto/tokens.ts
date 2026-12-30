import { createHash, randomBytes } from 'node:crypto';

/** A random secret for links, sessions and proofs: 256 bits from the platform's CSPRNG. */
export const token = () => randomBytes(32).toString('base64url');

/** How a secret is stored and looked up: its SHA-256 digest, never the secret itself. */
export const tokenHash = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * An identifier made from others, the same every time: for a record there must only ever be one
 * of, such as what one workflow did about one response. It is a UUID (version 8), not a secret.
 */
export const derivedId = (...parts: readonly string[]) => {
  const bytes = createHash('sha256').update(JSON.stringify(parts)).digest().subarray(0, 16);
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x80, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
};
