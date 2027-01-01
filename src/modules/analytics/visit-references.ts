import { visitReference, visitReferenceParts } from '@nithly/contracts';
import { tokenHash } from '../../platform/crypto/tokens.js';

/**
 * How visits are known here: by digests of the browser's random references, never by the
 * references. So nobody who reads the database can speak for a visit, and an earlier release,
 * which looks for the reference itself, can't tie a response to one.
 */
export const referenceDigest = tokenHash;
/** Which visit a form's reference is of: its first characters, as a digest. */
export const visitHandle = (session: string) =>
  tokenHash(`visit:${session.slice(0, visitReferenceParts.visit)}`);

const digits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
/** References count tenths of a second. */
const unitMs = 100;
/** How long a reference works, and how far ahead of this server's clock it may seem to be. */
const worksForMs = 2 * 60_000;
const aheadMs = 60_000;

/** What a form's reference says, unproven until its visit is found. */
export const readVisitReference = (value: unknown) => {
  const parsed = visitReference.safeParse(value);
  if (!parsed.success) {
    return null;
  }
  const { visit, made } = visitReferenceParts;
  const number = [...parsed.data.slice(visit, visit + made)].reduce(
    (total, digit) => total * digits.length + digits.indexOf(digit),
    0,
  );
  return {
    handle: visitHandle(parsed.data),
    madeAfterMs: number * unitMs,
    once: parsed.data.slice(visit + made),
  };
};

/** Whether a reference made that long after its visit began still works. */
export const worksNow = (visitBeganAt: Date, madeAfterMs: number, now: Date) => {
  const age = now.getTime() - visitBeganAt.getTime() - madeAfterMs;
  return age <= worksForMs && age >= -aheadMs;
};
