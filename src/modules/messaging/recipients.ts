import { createHmac, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';

const digestBytes = 32;
const idBytes = 16;
const macBytes = 32;

const uuidBytes = (id: string) => Buffer.from(id.replaceAll('-', ''), 'hex');
const uuidOf = (bytes: Buffer) =>
  bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

/**
 * Addresses as identifiers. Each is an HMAC under a secret this server keeps outside the
 * database, so someone holding only the database can't find an address by trying likely ones.
 * Records made under an earlier secret are still found while that secret is configured.
 */
@Injectable()
export class Recipients {
  constructor(@Inject(CONFIG) private readonly config: Config) {}

  private get secrets() {
    const { secrets } = this.config.customerEmail;
    if (secrets.length === 0) {
      throw new Error('Customer email is not configured.');
    }
    return secrets;
  }

  private mac(secret: string, purpose: string, value: string | Buffer) {
    return createHmac('sha256', Buffer.from(secret, 'hex'))
      .update(`${purpose}:`)
      .update(value)
      .digest();
  }

  private digest(secret: string, email: string) {
    return this.mac(secret, 'recipient', email.trim().toLowerCase()).toString('hex');
  }

  /** The identifier new records use. */
  id(email: string) {
    return this.ids(email)[0] ?? '';
  }

  /** Every identifier an address may be recorded under, the current one first. */
  ids(email: string) {
    return this.secrets.map((secret) => this.digest(secret, email));
  }

  /** Whether a stored identifier is this address's. */
  same(id: string, email: string) {
    return this.ids(email).includes(id);
  }

  /** What a link needs to stop one workspace's emails to one address, without naming either. */
  stopToken(orgId: string, email: string) {
    const [secret = ''] = this.secrets;
    const about = Buffer.concat([uuidBytes(orgId), Buffer.from(this.digest(secret, email), 'hex')]);
    return Buffer.concat([about, this.mac(secret, 'stop', about)]).toString('base64url');
  }

  /** Whose emails a link stops, or null if it isn't one of ours. */
  readStopToken(token: string) {
    const bytes = Buffer.from(token, 'base64url');
    if (bytes.length !== idBytes + digestBytes + macBytes) {
      return null;
    }
    const about = bytes.subarray(0, idBytes + digestBytes);
    const mac = bytes.subarray(idBytes + digestBytes);
    return this.secrets.some((secret) => timingSafeEqual(this.mac(secret, 'stop', about), mac))
      ? {
          orgId: uuidOf(about.subarray(0, idBytes)),
          recipient: about.subarray(idBytes).toString('hex'),
        }
      : null;
  }
}
