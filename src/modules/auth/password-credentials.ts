import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import type { PasswordCredential } from '../../core/users.repository.js';

export const passwordIdentity = (email: string) => ({
  issuer: 'urn:nithly:password',
  subject: email,
});

const options = { N: 32_768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 };

const passwordDigest = (password: string, salt: string) =>
  new Promise<Buffer>((resolve, reject) => {
    scrypt(password, Buffer.from(salt, 'hex'), 32, options, (error, digest) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(digest);
    });
  });

export const hashPassword = async (password: string): Promise<PasswordCredential> => {
  const salt = randomBytes(16).toString('hex');
  const digest = await passwordDigest(password, salt);
  return { salt, digest: digest.toString('hex'), version: randomUUID() };
};

export const matchesPassword = async (password: string, credential?: PasswordCredential) => {
  const digest = await passwordDigest(password, credential?.salt ?? '0'.repeat(32));
  const expected = Buffer.from(credential?.digest ?? '0'.repeat(64), 'hex');
  return timingSafeEqual(digest, expected) && credential !== undefined;
};
