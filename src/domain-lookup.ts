import { Resolver } from 'node:dns/promises';
import { Injectable } from '@nestjs/common';

export type TxtLookup =
  { kind: 'records'; values: string[] } | { kind: 'missing' } | { kind: 'failed' };

export type LookupOptions = {
  /** Milliseconds per try. */
  timeout: number;
  tries: number;
  /** Milliseconds for the whole lookup, whatever the resolver does. */
  deadline: number;
  /** Name servers to ask instead of the system's. Only tests set this. */
  servers?: string[];
};

const production: LookupOptions = { timeout: 5_000, tries: 2, deadline: 12_000 };
const missingCodes = new Set(['ENODATA', 'ENOTFOUND', 'NOTFOUND']);

/**
 * Reads the TXT records at a name with Node's own resolver. A missing name or record is
 * `missing`; a timeout, refusal or any other failure is `failed`, never an exception.
 */
export const lookupTxt = async (name: string, options: LookupOptions): Promise<TxtLookup> => {
  const resolver = new Resolver({ timeout: options.timeout, tries: options.tries });
  if (options.servers) {
    resolver.setServers(options.servers);
  }
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<TxtLookup>((resolve) => {
    timer = setTimeout(() => {
      resolver.cancel();
      resolve({ kind: 'failed' });
    }, options.deadline);
  });
  const lookup = resolver.resolveTxt(name).then(
    (records): TxtLookup => ({ kind: 'records', values: records.map((chunks) => chunks.join('')) }),
    (error: unknown): TxtLookup =>
      error instanceof Error && 'code' in error && missingCodes.has(String(error.code))
        ? { kind: 'missing' }
        : { kind: 'failed' },
  );
  try {
    return await Promise.race([lookup, expired]);
  } finally {
    clearTimeout(timer);
  }
};

/** DNS for domain verification. Integration tests replace `txt` on the instance. */
@Injectable()
export class DomainLookup {
  txt(name: string) {
    return lookupTxt(name, production);
  }
}
