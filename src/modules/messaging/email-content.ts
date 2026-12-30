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
