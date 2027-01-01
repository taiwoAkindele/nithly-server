import { holdsCode, holdsLongNumber, looksLikeEmail, looksLikePhone } from './normalise.js';

/**
 * What is kept of a page's address. It is decided here and nowhere else, before anything is stored,
 * whatever the script sent: for page views, a visit's first page, where a response came from, and
 * the pages added to a campaign. Nothing it is given is ever logged or sent back.
 *
 * In this order: everything after `?`, `#` or `;` goes; emails, phone numbers, codes and numbers
 * become `:id`; so does what follows a word that usually comes before a person or a secret; then
 * what follows one of the website's own rules. Everything else stays, in any language and in
 * the letters it was sent in, because `/Offers` and `/offers` can be two pages.
 *
 * Cleaning something that is clean changes nothing, which the clean-up command relies on.
 */
const hidden = ':id';
const partLimit = 100;
const pathLimit = 200;
/** Some tools encode what is encoded already. Nobody does so this often. */
const decodings = 5;

const plural = (words: string) => new Set(words.split(' ').flatMap((word) => [word, `${word}s`]));
/** What follows is usually one person, or something of theirs: the next part is hidden. */
const personWords = plural(
  'customer client user member patient student order invoice booking account profile',
);
/** What follows lets somebody in, wherever it stands: everything after is hidden. */
const secretWords = plural(
  'reset verify confirm invite token verification confirmation invitation activate activation ' +
    'unsubscribe passwordreset resetpassword verifyemail emailverification confirmemail ' +
    'acceptinvite acceptinvitation magiclink',
);
/** In `/reset-password` or `/accept-invite`. In a longer name, such as an article's, it's a word. */
const nameWords = 3;

/** The same whichever way it is typed: for comparing and recognising, never for keeping. */
const plainOf = (text: string) =>
  text
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/\p{Pd}/gu, '-');
const folded = (text: string) => plainOf(text).toLowerCase();

/** An address part as people read it, or nothing if it can't be read. */
const decoded = (raw: string) => {
  let text = raw;
  for (let round = 0; /%[0-9a-f]{2}/iu.test(text); round += 1) {
    if (round === decodings) {
      return undefined;
    }
    try {
      // A percent sign by itself is only that: `/50%-off`.
      text = decodeURIComponent(text.replace(/%(?![0-9a-f]{2})/giu, '%25'));
    } catch {
      return undefined;
    }
  }
  return text;
};

/** The parts of an address. `null`, always last: nobody can say what is there or after it. */
const partsOf = (path: string) => {
  const parts: (string | null)[] = [];
  for (const raw of path.split('/')) {
    const text = decoded(raw);
    if (text === undefined) {
      return [...parts, null];
    }
    // What was encoded may hold these too.
    const end = text.search(/[?#]/u);
    for (const piece of (end < 0 ? text : text.slice(0, end)).split(/[/\\]/u)) {
      const part = (piece.split(';', 1)[0] ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
      if (part) {
        parts.push(part);
      }
    }
    if (end >= 0) {
      return parts;
    }
  }
  return parts;
};

const wordsOf = (plain: string) =>
  plain
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1-$2')
    .toLowerCase()
    .replace(/\.(?:php|html?|aspx?|jsp)$/u, '')
    .split(/[-_.~+ ]+/u)
    .filter(Boolean);
/** `/customers`, `/my-account`, and not `/customer-service`. */
const namesPerson = (words: string[]) =>
  words.length <= nameWords && personWords.has(words.at(-1) ?? '');
const namesSecret = (words: string[]) =>
  words.length <= nameWords && words.some((word) => secretWords.has(word));

/** Characters that no readable page name has, or that hide something in one. */
const unreadable = /[\p{Cc}\p{Cs}\p{Co}\p{Cn}@=<>"`{}|^[\]]|(?![\u200c\u200d])\p{Cf}/u;
const isYear = (text: string) => /^20\d\d$/u.test(text);

const identifies = (part: string, plain: string) => {
  if (part === hidden) {
    return true;
  }
  const [, word, number] = /^(\p{L}+)[-_. ]*(\p{Nd}{3,})$/u.exec(plain.toLowerCase()) ?? [];
  return (
    /^\.{1,2}$/u.test(part) ||
    unreadable.test(part) ||
    looksLikeEmail(plain) ||
    looksLikePhone(plain) ||
    (/^\p{Nd}+$/u.test(plain) && !isYear(plain)) ||
    holdsLongNumber(plain) ||
    holdsCode(plain) ||
    // `/order-10452`
    (word !== undefined && number !== undefined && (personWords.has(word) || secretWords.has(word)))
  );
};

/** At most so many whole characters, ending with a whole word, or nothing if it is one long word. */
const shortened = (part: string) => {
  const letters = Array.from(part);
  if (letters.length <= partLimit) {
    return part;
  }
  const kept = letters.slice(0, partLimit).join('');
  const end = Math.max(...['-', '_', ' '].map((mark) => kept.lastIndexOf(mark)));
  return end > 0 ? kept.slice(0, end) : hidden;
};

/** A website's own rules, ready to use: each is the beginning of an address, by its parts. */
export type PathRules = readonly (readonly string[])[];
const segments = (path: string) => path.split('/').filter(Boolean);
export const pathRules = (paths: readonly string[] = []): PathRules =>
  paths.map((path) => segments(path).map(folded));
/** Whether a rule hides something of an address: what comes after it, if anything does. */
const applies = (rule: readonly string[], parts: readonly string[]) =>
  parts.length > rule.length && rule.every((part, index) => part === folded(parts[index] ?? ''));

/** A page's address as it is kept, or null if it isn't one. */
export const normalisePath = (raw: string, rules: PathRules = []): string | null => {
  if (!raw.startsWith('/')) {
    return null;
  }
  const parts = partsOf(raw.split(/[?#]/u, 1)[0] ?? '');
  let shown: string[] = [];
  let personNext = false;
  for (const [index, part] of parts.entries()) {
    if (part === null) {
      shown.push(hidden);
      break;
    }
    const plain = plainOf(part);
    const words = wordsOf(plain);
    shown.push(personNext || identifies(part, plain) ? hidden : shortened(part));
    if (namesSecret(words)) {
      shown.push(...(index < parts.length - 1 ? [hidden] : []));
      break;
    }
    personNext = namesPerson(words);
  }
  // The rules are cleaned the same way, so they also find an address that was cleaned before.
  const from = Math.min(...rules.filter((rule) => applies(rule, shown)).map((rule) => rule.length));
  if (Number.isFinite(from)) {
    shown = [...shown.slice(0, from), hidden];
  }
  while (shown.length > 1 && `/${shown.join('/')}`.length > pathLimit) {
    shown.pop();
  }
  return `/${shown.join('/')}`;
};

/** Whether something of an address is hidden. */
export const hidesSomething = (path: string) => segments(path).includes(hidden);
/** Whether two rules, or two addresses, are the same however they are written. */
export const samePath = (one: string, other: string) => folded(one) === folded(other);
