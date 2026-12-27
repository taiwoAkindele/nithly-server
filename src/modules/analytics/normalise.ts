import type { AnalyticsChannel, CampaignTags } from '@nithly/contracts';
import type { Tags } from './analytics.repository.js';

/**
 * What analytics keeps of an address, a campaign tag or a referrer, decided on the server
 * whatever the script sent. Nothing that looks like an email address, a phone number or an
 * identifier is kept: some sites put those in their addresses and links.
 */
const pathLimit = 200;
const tagLimit = 100;

const looksLikeEmail = (value: string) => /@|%40/iu.test(value);
const looksLikePhone = (value: string) =>
  (value.match(/\d/gu)?.length ?? 0) >= 7 && /^[+\d\s().-]+$/u.test(value);
const looksLikeId = (value: string) =>
  /^\d+$/u.test(value) ||
  /^[0-9a-f]{8,}$/iu.test(value) ||
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value) ||
  (value.length >= 20 && /\d/u.test(value) && /^[A-Za-z0-9_-]+$/u.test(value));

const decoded = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/**
 * A page's path, as reports show it: lower-cased, without its query or fragment, each segment
 * that could identify someone replaced by `:id`, at most 200 characters. Null if it isn't a path.
 */
export const normalisePath = (raw: string): string | null => {
  const path = raw.split(/[?#]/u, 1)[0] ?? '';
  if (!path.startsWith('/')) {
    return null;
  }
  const segments = path
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      const value = decoded(segment).toLowerCase();
      if (
        value.length > 24 ||
        looksLikeEmail(value) ||
        looksLikePhone(value) ||
        looksLikeId(value) ||
        !/^[a-z0-9._~+-]+$/u.test(value)
      ) {
        return ':id';
      }
      return value;
    });
  let result = `/${segments.join('/')}`;
  while (result.length > pathLimit) {
    result = result.slice(0, result.lastIndexOf('/')) || '/';
  }
  return result;
};

/** A campaign tag kept to letters, digits and `-_.+ `, or nothing if it could identify someone. */
export const normaliseTag = (raw: string | undefined): string | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  const value = raw.trim().toLowerCase();
  if (looksLikeEmail(value) || looksLikePhone(value)) {
    return undefined;
  }
  const kept = value
    .replace(/[^a-z0-9 _.+-]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, tagLimit);
  if (!kept || /^[0-9a-f]{16,}$/u.test(kept) || (kept.length >= 20 && looksLikeId(kept))) {
    return undefined;
  }
  return kept;
};

export const normaliseTags = (raw: CampaignTags | undefined): Tags | undefined => {
  if (!raw) {
    return undefined;
  }
  const tags: Tags = {};
  for (const key of ['source', 'medium', 'campaign', 'content', 'term'] as const) {
    const value = normaliseTag(raw[key]);
    if (value) {
      tags[key] = value;
    }
  }
  return Object.keys(tags).length > 0 ? tags : undefined;
};

/** A referring site's host name, without `www.`, or nothing for the site itself or a bad value. */
export const normaliseReferrer = (
  raw: string | undefined,
  ownHosts: readonly string[] = [],
): string | undefined => {
  const host = raw?.trim().toLowerCase().replace(/\.$/u, '');
  if (!host || host.length > 253 || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(host)) {
    return undefined;
  }
  const bare = host.replace(/^www\./u, '');
  return ownHosts.some((own) => own.replace(/^www\./u, '') === bare) ? undefined : bare;
};

const searchEngines = [
  'google.',
  'bing.com',
  'duckduckgo.com',
  'yahoo.',
  'yandex.',
  'baidu.com',
  'ecosia.org',
];
const socialSites = [
  'facebook.com',
  'fb.com',
  'fb.me',
  'instagram.com',
  'x.com',
  'twitter.com',
  't.co',
  'linkedin.com',
  'lnkd.in',
  'tiktok.com',
  'whatsapp.com',
  'wa.me',
  'youtube.com',
  'pinterest.com',
  'snapchat.com',
  'threads.net',
];
const paidMedia = new Set([
  'cpc',
  'ppc',
  'paid',
  'paidsocial',
  'paid_social',
  'paid-social',
  'display',
  'cpm',
]);
const matches = (host: string, entry: string) =>
  entry.endsWith('.')
    ? host.startsWith(entry) || host.includes(`.${entry}`)
    : host === entry || host.endsWith(`.${entry}`);

/**
 * Where a visit came from, by fixed rules in a fixed order: campaign tags first (observed), then
 * the referring site (inferred), then direct. Documented in docs/api/analytics.md.
 */
export const channelOf = ({
  utm,
  referrer,
}: {
  utm?: Tags | undefined;
  referrer?: string | undefined;
}): AnalyticsChannel => {
  if (utm) {
    if (utm.medium && paidMedia.has(utm.medium)) {
      return 'paid';
    }
    if (utm.medium === 'email') {
      return 'email';
    }
    return 'campaign';
  }
  if (referrer) {
    if (searchEngines.some((entry) => matches(referrer, entry))) {
      return 'search';
    }
    if (socialSites.some((entry) => matches(referrer, entry))) {
      return 'social';
    }
    return 'referral';
  }
  return 'direct';
};

/** The source reports group by: the campaign's source tag, else the referring site. */
export const sourceOf = ({
  utm,
  referrer,
}: {
  utm?: Tags | undefined;
  referrer?: string | undefined;
}) => utm?.source ?? referrer ?? null;

const crawlers =
  /bot\b|bot\/|crawl|spider|slurp|headless|lighthouse|pingdom|uptime|python-requests|curl\/|wget|go-http-client|okhttp|axios\//iu;
/** Automated clients, checked from the request's user agent, which is never stored. */
export const isAutomated = (userAgent: string | undefined) =>
  !userAgent || crawlers.test(userAgent);

/**
 * A hosted form page's own arrival context: its campaign tags and the referring site, normalised
 * and bounded so it fits in the page's signed attempt token. Nothing else of the request is kept.
 */
export const observedArrival = (
  query: Record<string, unknown>,
  referer: string | undefined,
  ownHosts: readonly string[],
) => {
  const tag = (name: string) => {
    const value = query[`utm_${name}`];
    return typeof value === 'string' ? value.slice(0, 200) : undefined;
  };
  const utm = normaliseTags({
    source: tag('source'),
    medium: tag('medium'),
    campaign: tag('campaign'),
    content: tag('content'),
    term: tag('term'),
  });
  let host: string | undefined;
  try {
    host = referer ? new URL(referer).hostname : undefined;
  } catch {
    host = undefined;
  }
  const referrer = normaliseReferrer(host, ownHosts);
  return utm || referrer ? { ...(utm && { utm }), ...(referrer && { referrer }) } : undefined;
};
