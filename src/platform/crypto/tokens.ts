import { createHash, randomBytes } from 'node:crypto';

/** A random secret for links, sessions and proofs: 256 bits from the platform's CSPRNG. */
export const token = () => randomBytes(32).toString('base64url');

/** How a secret is stored and looked up: its SHA-256 digest, never the secret itself. */
export const tokenHash = (value: string) => createHash('sha256').update(value).digest('hex');
