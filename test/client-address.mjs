import { randomBytes } from 'node:crypto';

/**
 * A client address of a test file's own, from the documentation range. Test files run at once
 * against one database, and sign-in is limited per address, so sharing one would make them use up
 * each other's allowance. Send it as X-Forwarded-For to a server with TRUST_PROXY=loopback.
 */
export const clientAddress = () =>
  `2001:db8:${randomBytes(6).toString('hex').match(/.{4}/g).join(':')}::1`;
