import { contactLimits, type ContactProperty, contactPropertyKeys } from '@nithly/contracts';
import { tokenHash } from '../../platform/crypto/tokens.js';
import type { Contact, StoredValues } from './contacts.repository.js';

/** Lower case without accents, so "Ọlá" and "ola" find each other. */
export const normalised = (text: string) =>
  text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim();

/** One line of text, tidied. Control characters become spaces. */
export const tidy = (text: string) =>
  text
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim()
    .slice(0, contactLimits.value)
    .trim();

const digits = (text: string) => text.replace(/\D/gu, '');

/**
 * A phone number as people may type it: all its digits, its last ten, and those after a zero, so
 * 0803… finds +234 803….
 */
const phoneTokens = (phone: string) => {
  const all = digits(phone);
  if (all.length === 0) {
    return [];
  }
  const local = all.slice(-10);
  return all.length > 10 ? [all, local, `0${local}`] : [all];
};

const words = (text: string) => {
  const whole = normalised(text).split(/\s+/u).filter(Boolean);
  return whole.flatMap((word) => [word, ...word.split(/[^\p{L}\p{N}]+/u).filter(Boolean)]);
};

/** What a search matches the start of: each word of the name and work, the email, the phone. */
export const searchTokens = ({ email, values }: Pick<Contact, 'email' | 'values'>) => [
  ...new Set([
    ...contactPropertyKeys
      .filter((key) => key !== 'phone')
      .flatMap((key) => words(values[key]?.value ?? '')),
    ...(email ? words(email) : []),
    ...phoneTokens(values.phone?.value ?? ''),
  ]),
];

/** A search typed by a member: each word must start one of a contact's tokens. */
export const searchPrefixes = (query: string) => {
  const text = normalised(query);
  // A phone number typed with spaces or brackets is one number, not several words.
  if (/^\+?[\d\s().-]+$/u.test(text) && digits(text).length >= 3) {
    return [digits(text)];
  }
  return text.split(/\s+/u).filter(Boolean).slice(0, 8);
};

const nameOf = (values: StoredValues) =>
  values.fullName?.value ||
  [values.firstName?.value, values.lastName?.value].filter(Boolean).join(' ');

/** What to call a contact: a name, or else its email or phone number. */
export const displayName = ({ email, values }: Pick<Contact, 'email' | 'values'>) =>
  nameOf(values) || email || values.phone?.value || 'Unnamed contact';

/** A contact needs something to know the person by. */
export const identifiable = ({ email, values }: Pick<Contact, 'email' | 'values'>) =>
  Boolean(email || nameOf(values) || values.phone?.value);

export const sameValue = (property: ContactProperty, one: string, other: string) =>
  property === 'phone'
    ? digits(one) === digits(other)
    : normalised(one).replace(/\s+/gu, ' ') === normalised(other).replace(/\s+/gu, ' ');

/** The digest of one address in one workspace, to recognise it without storing it again. */
export const emailKeyOf = (orgId: string, email: string) => tokenHash(`contact:${orgId}:${email}`);

/** Fields derived from a contact's own values, written with every change to them. */
export const derived = (contact: Pick<Contact, 'email' | 'values'>) => ({
  sortName: normalised(displayName(contact)),
  searchTokens: searchTokens(contact),
});
