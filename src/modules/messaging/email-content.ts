/** One line, without control characters, for a subject, a name or a line of an email. */
export const oneLine = (text: string) =>
  text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .trim();

/** The sender's name people see. It says who the email is really from. */
export const senderName = (workspace: string) => `${oneLine(workspace).slice(0, 60)} via Nithly`;

/** Endings common enough in links that mail programs, or people, would follow them. */
const endings =
  'com|net|org|io|co|ng|africa|info|biz|xyz|online|site|store|shop|app|link|live|top|club|me|ly|gl|gd|cc|tk|ke|gh|za|tz|ug|rw|uk|us|eu|ru|cn';
const webAddress = new RegExp(
  `(?:[a-z][a-z0-9+.-]*://|www\\.)([^\\s/?#]+)|(?<![\\w@.-])((?:[a-z0-9-]+\\.)+(?:${endings}))(?![\\w-])`,
  'gi',
);

/**
 * Host names a message would lead to, however they are written. Nithly's name is on these
 * emails, so they may only lead to pages the business has shown to be its own.
 */
export const hostnamesIn = (text: string) =>
  [...text.matchAll(webAddress)].map((match) =>
    (match[1] ?? match[2] ?? '')
      .toLowerCase()
      .replace(/^.*@/, '')
      .replace(/^www\.|:\d+$|[.,;:!?)\]}'"]+$/g, ''),
  );

const wordsOf = (text: string): string[] =>
  text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
/** Words that say nothing about whose name it is. */
const common = new Set(
  'the and for of from by via ltd limited inc plc llc co company group global international africa nigeria team support service services customer care help desk info office admin sales security account accounts bank online shop store'.split(
    ' ',
  ),
);

/**
 * Whether a sender's name could be taken for someone else. It may not look like an address or
 * use Nithly's name, and one the business chose has to share a word with its workspace or a
 * website it has verified. “via Nithly” follows it whatever it says.
 */
export const misleading = (
  chosen: string | null,
  workspace: string,
  hostnames: ReadonlySet<string>,
) => {
  const name = oneLine(chosen ?? workspace);
  if (
    name.includes('@') ||
    /nithly/i.test(name.normalize('NFKC')) ||
    hostnamesIn(name).some((hostname) => !hostnames.has(hostname))
  ) {
    return true;
  }
  if (chosen === null) {
    return false;
  }
  if (!/^[\p{L}\p{M}\p{N} &'’.,()+/!-]+$/u.test(name)) {
    return true;
  }
  const own = wordsOf(workspace);
  const words = wordsOf(name).filter((word) => !common.has(word));
  const sites = [...hostnames].map((hostname) => (hostname.split('.')[0] ?? '').replace(/-/g, ''));
  return !(
    wordsOf(name).join(' ') === own.join(' ') ||
    words.some((word) => own.includes(word)) ||
    sites.some(
      (site) =>
        words.some((word) => word.length >= 4 && site.includes(word)) || site === words.join(''),
    )
  );
};

/** An address of one of these websites, over HTTPS and with nothing hidden in it, or null. */
export const pageOn = (url: string, hostnames: ReadonlySet<string>) => {
  if (!URL.canParse(url)) {
    return null;
  }
  const page = new URL(url);
  return page.protocol === 'https:' &&
    !page.username &&
    !page.password &&
    !page.port &&
    hostnames.has(page.hostname)
    ? page
    : null;
};
