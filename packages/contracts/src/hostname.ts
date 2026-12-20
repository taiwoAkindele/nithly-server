/**
 * The one rule set for turning what a person types into a website's host name. The browser keeps
 * an exact copy (nithly-web/src/marketing/hostname.ts) for its preview; the server's answer is the
 * one stored. Both run hostname.cases.json, so the copies cannot drift apart.
 *
 * Only the WHATWG URL parser is used, which behaves the same in Node.js and browsers, including
 * the conversion of international names to their ASCII (punycode) form.
 */
export const hostnameProblems = {
  empty: 'Enter your website’s domain, such as shop.example.com.',
  invalid: 'Enter a domain such as shop.example.com.',
  scheme: 'Use a web address that starts with http:// or https://, or just the domain.',
  credentials: 'Remove the user name or password from the address.',
  port: 'Remove the port number from the address.',
  address: 'Use a domain name, not an IP address.',
  local: 'Use a public domain, not a local name.',
  reserved: 'Use a public domain. Test and example names can’t be verified.',
  length: 'This domain is too long.',
} as const;

export type HostnameProblem = keyof typeof hostnameProblems;
export type NormalizedHostname =
  { ok: true; hostname: string; discarded: boolean } | { ok: false; reason: HostnameProblem };

/** Names set aside for testing and documentation (RFC 2606 and RFC 6762). */
const reservedSuffixes = ['test', 'example', 'invalid', 'local'];
const reservedDomains = ['example.com', 'example.net', 'example.org'];
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Reduces a domain or a pasted web address to its canonical host name: lower case, ASCII, no
 * trailing dot. A path, query or fragment is dropped and reported as `discarded`. Reserved test
 * names pass only where `allowReserved` is set (development and test servers).
 */
export const normalizeHostname = (
  input: string,
  { allowReserved = false }: { allowReserved?: boolean } = {},
): NormalizedHostname => {
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, reason: 'empty' };
  }
  if (trimmed.length > 2048) {
    return { ok: false, reason: 'length' };
  }

  let url: URL;
  try {
    url = new URL(hasScheme.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'scheme' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'credentials' };
  }
  if (url.port) {
    return { ok: false, reason: 'port' };
  }

  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (hostname.startsWith('[')) {
    return { ok: false, reason: 'address' };
  }
  const labels = hostname.split('.');
  const last = labels.at(-1) ?? '';
  if (/^\d+$/.test(last)) {
    return { ok: false, reason: 'address' };
  }
  if (last === 'localhost') {
    return { ok: false, reason: 'local' };
  }
  if (hostname.length > 253) {
    return { ok: false, reason: 'length' };
  }
  if (labels.length < 2 || !labels.every((part) => label.test(part))) {
    return { ok: false, reason: 'invalid' };
  }
  const reserved =
    reservedSuffixes.includes(last) ||
    reservedDomains.some((name) => hostname === name || hostname.endsWith(`.${name}`));
  if (!allowReserved && reserved) {
    return { ok: false, reason: 'reserved' };
  }

  const discarded = url.pathname !== '/' || url.search !== '' || url.hash !== '';
  return { ok: true, hostname, discarded };
};
