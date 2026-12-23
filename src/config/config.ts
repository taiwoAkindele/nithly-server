import { isIP } from 'node:net';
import { z } from 'zod';
import { type LogLevel, logLevels } from '../platform/logging/logger.js';

/**
 * Configuration comes from the environment, is validated once at startup, and is read by the rest
 * of the code through the typed sections `readConfig` returns, never by variable name.
 *
 * Nothing here depends on the name of a deployment. NODE_ENV isn't read at all: it's left to the
 * libraries that recognise it. Every rule is the same for every deployment; the few allowances for
 * a developer's machine follow from facts about the configured addresses (a loopback origin, a
 * database on this machine or its container network), never from a label.
 */

/** A configuration problem: the variables involved and a fixed message that holds no values. */
export class ConfigError extends Error {
  constructor(
    readonly keys: readonly string[],
    message: string,
  ) {
    super(message);
    this.name = 'ConfigError';
  }
}

const proxyPresets = ['loopback', 'linklocal', 'uniquelocal'] as const;

/** One proxy address, a CIDR range, or one of Express's named ranges. */
const proxyEntry = (entry: string) => {
  if ((proxyPresets as readonly string[]).includes(entry)) {
    return true;
  }
  const [address = '', prefix, ...rest] = entry.split('/');
  const family = isIP(address);
  if (family === 0 || rest.length > 0) {
    return false;
  }
  if (prefix === undefined) {
    return true;
  }
  const bits = Number(prefix);
  // A range that covers everything would believe any client's forwarded headers.
  return /^\d{1,3}$/.test(prefix) && bits >= 1 && bits <= (family === 4 ? 32 : 128);
};

/**
 * Proxies whose X-Forwarded-* headers are believed: `false` (none, the default), a hop count of
 * 1 to 3, or a comma-separated list of addresses, CIDR ranges and Express's named ranges. `true`
 * (believe anyone) is refused.
 */
const trustProxy = z
  .string()
  .default('false')
  .transform((value, context) => {
    const trimmed = value.trim();
    if (trimmed === 'false') {
      return false as const;
    }
    if (/^[1-3]$/.test(trimmed)) {
      return Number(trimmed);
    }
    const entries = trimmed.split(',').map((entry) => entry.trim());
    if (entries.length === 0 || !entries.every(proxyEntry)) {
      context.addIssue({ code: 'custom', message: 'Invalid TRUST_PROXY' });
      return z.NEVER;
    }
    return entries;
  });

/** MongoDB's own rules for a database name. */
const databaseName = z
  .string()
  .min(1)
  .refine((name) => Buffer.byteLength(name) < 64 && !/[/\\. "$*<>:|?\0]/.test(name));

const environment = z.object({
  LOG_LEVEL: z.enum(logLevels).default('info'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  HOST: z.string().min(1).default('127.0.0.1'),
  APP_ORIGIN: z.url(),
  /**
   * Where the dashboard calls the API, when that isn't the dashboard's own origin. Dashboard
   * requests are then answered on this host only, with CORS for APP_ORIGIN alone. Unset: the API
   * shares APP_ORIGIN, and the dashboard's host forwards /api to it.
   */
  API_ORIGIN: z.url().optional(),
  /**
   * Where public forms are served, on a different host name from the dashboard so the
   * dashboard's host-only session cookie is never sent there. Unset: no public routes.
   */
  PUBLIC_ORIGIN: z.url().optional(),
  TRUST_PROXY: trustProxy,
  /** Signs form attempt tokens (64 hex characters). Required with PUBLIC_ORIGIN. */
  FORMS_SECRET: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
  /** Run background jobs in this process. Off for processes that must not send anything. */
  JOB_RUNNER: z.enum(['on', 'off']).default('on'),
  /**
   * Email the team about new responses. Off by default, so a server with a live mail provider
   * never emails real people by accident; deliveries are recorded as skipped.
   */
  NOTIFICATION_EMAIL: z.enum(['on', 'off']).default('off'),
  MONGODB_URI: z.string().regex(/^mongodb(?:\+srv)?:\/\//),
  MONGODB_DATABASE: databaseName,
  OIDC_ISSUER: z.url().optional(),
  OIDC_CLIENT_ID: z.string().min(1).optional(),
  OIDC_CLIENT_SECRET: z.string().min(1).optional(),
  AUTH_CODE_SECRET: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
  AUTH_MAIL_TRANSPORT: z.enum(['mailpit', 'resend']).optional(),
  AUTH_EMAIL_FROM: z.string().trim().max(320).optional(),
  AUTH_MAILPIT_URL: z.url().optional(),
  RESEND_API_KEY: z.string().min(1).optional(),
  DEFAULT_ORGANIZATION_SEATS: z.coerce.number().int().min(1).max(10_000).default(5),
  /** Websites a workspace may keep active unless its own websiteLimit says otherwise. */
  DEFAULT_WORKSPACE_WEBSITES: z.coerce.number().int().min(1).max(1_000).default(10),
  /** How long audit events are kept before MongoDB removes them. */
  AUDIT_RETENTION_DAYS: z.coerce.number().int().min(30).max(3_650).default(365),
  /**
   * Nithly's published Terms of Service and data processing agreement: their versions and links,
   * all four or none. Until they're set, no workspace without an earlier acceptance can collect
   * real data. Publishing new versions never removes eligibility; owners are asked to decide.
   */
  TERMS_VERSION: z.string().trim().min(1).max(64).optional(),
  TERMS_URL: z.url().optional(),
  DPA_VERSION: z.string().trim().min(1).max(64).optional(),
  DPA_URL: z.url().optional(),
  /** A short summary of what changed in the current versions, shown to owners. */
  AGREEMENTS_SUMMARY: z.string().trim().max(500).optional(),
  /**
   * Nithly's published Privacy Policy: its version and link, both or neither. Sign-up needs it
   * and the Terms: until both are set, no account can be created.
   */
  PRIVACY_VERSION: z.string().trim().min(1).max(64).optional(),
  PRIVACY_URL: z.url().optional(),
});

/** This machine: names and addresses whose traffic never leaves it. */
export const isLoopback = (hostname: string) => {
  const name = hostname.toLowerCase();
  return (
    name === 'localhost' ||
    name === '[::1]' ||
    name === '::1' ||
    (isIP(name) === 4 && name.startsWith('127.'))
  );
};

/** Loopback, or a name under .localhost, which browsers resolve to this machine. */
export const isLocalHost = (hostname: string) =>
  isLoopback(hostname) || hostname.toLowerCase().endsWith('.localhost');

/**
 * This machine or its private container network: loopback, or a single-label name such as a
 * Compose service (`mongo`, `mailpit`), which only resolves on that network.
 */
const isLocalService = (hostname: string) =>
  isLocalHost(hostname) || (isIP(hostname) === 0 && /^[a-z0-9-]+$/i.test(hostname));

const readSender = (value?: string) => {
  if (!value) {
    return undefined;
  }
  const address = z.email();
  if (address.safeParse(value).success) {
    return { email: value, name: undefined };
  }

  const [, name, email] = /^([^<>\r\n]+)<([^<>\r\n]+)>$/u.exec(value) ?? [];
  const parsed = address.safeParse(email?.trim());
  if (!name?.trim() || !parsed.success) {
    throw new ConfigError(['AUTH_EMAIL_FROM'], 'Invalid environment variables: AUTH_EMAIL_FROM');
  }
  return { email: parsed.data, name: name.trim() };
};

/** An origin with nothing after it, over HTTP(S). */
const readOrigin = (key: string, value: string) => {
  const origin = new URL(value);
  if (value !== origin.origin || !['http:', 'https:'].includes(origin.protocol)) {
    throw new ConfigError([key], `${key} must be a canonical HTTP(S) origin without a path.`);
  }
  return origin;
};

/**
 * The hosts in a MongoDB connection string and whether the connection must use TLS. Without TLS,
 * credentials and data cross the network in the clear, so it's required unless every host is on
 * this machine or its container network; there, the URI's own settings apply.
 */
export const readDatabaseTransport = (uri: string) => {
  const [, srv, hostList = '', query = ''] =
    /^mongodb(\+srv)?:\/\/(?:[^@/?]*@)?([^/?]*)[^?]*(?:\?(.*))?$/.exec(uri) ?? [];
  const hosts = hostList
    .split(',')
    .filter(Boolean)
    .map((host) => (host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0]))
    .filter((host): host is string => Boolean(host));
  if (hosts.length === 0) {
    throw new ConfigError(['MONGODB_URI'], 'MONGODB_URI must name at least one host.');
  }
  const options = new Map(
    [...new URLSearchParams(query)].map(([key, value]) => [key.toLowerCase(), value.toLowerCase()]),
  );
  const local = !srv && hosts.every(isLocalService);
  if (!local) {
    if (options.get('tls') === 'false' || options.get('ssl') === 'false') {
      throw new ConfigError(
        ['MONGODB_URI'],
        'MONGODB_URI must use TLS unless every host is on this machine or its container network.',
      );
    }
    const weakened = ['tlsinsecure', 'tlsallowinvalidcertificates', 'tlsallowinvalidhostnames'];
    if (weakened.some((key) => options.get(key) === 'true')) {
      throw new ConfigError(['MONGODB_URI'], 'MONGODB_URI must verify the server’s certificate.');
    }
  }
  return { hosts, tls: !local };
};

export const readConfig = (env: NodeJS.ProcessEnv = process.env) => {
  const result = environment.safeParse(env);
  if (!result.success) {
    const keys = [...new Set(result.error.issues.map((issue) => String(issue.path[0])))];
    throw new ConfigError(keys, `Invalid environment variables: ${keys.join(', ')}`);
  }
  const value = result.data;
  const sender = readSender(value.AUTH_EMAIL_FROM);
  const appOrigin = readOrigin('APP_ORIGIN', value.APP_ORIGIN);
  // Plain HTTP only where the traffic stays on this machine.
  if (appOrigin.protocol !== 'https:' && !isLoopback(appOrigin.hostname)) {
    throw new ConfigError(['APP_ORIGIN'], 'APP_ORIGIN must use HTTPS outside a loopback address.');
  }

  const issuer = value.OIDC_ISSUER ? new URL(value.OIDC_ISSUER) : undefined;
  if (issuer || value.OIDC_CLIENT_ID || value.OIDC_CLIENT_SECRET) {
    if (!issuer || !value.OIDC_CLIENT_ID || !value.OIDC_CLIENT_SECRET) {
      throw new ConfigError(
        ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET'],
        'Set all OIDC settings when enabling OIDC.',
      );
    }
    if (
      issuer.username ||
      issuer.password ||
      issuer.search ||
      issuer.hash ||
      (issuer.protocol !== 'https:' &&
        (issuer.protocol !== 'http:' || !isLoopback(issuer.hostname)))
    ) {
      throw new ConfigError(
        ['OIDC_ISSUER'],
        'An HTTPS OIDC issuer is required outside a loopback address.',
      );
    }
  }

  if (value.AUTH_MAIL_TRANSPORT && (!value.AUTH_CODE_SECRET || !sender)) {
    throw new ConfigError(
      ['AUTH_CODE_SECRET', 'AUTH_EMAIL_FROM'],
      'Configure AUTH_CODE_SECRET and AUTH_EMAIL_FROM before enabling account email.',
    );
  }
  if (value.AUTH_MAIL_TRANSPORT === 'mailpit') {
    if (!value.AUTH_MAILPIT_URL) {
      throw new ConfigError(['AUTH_MAILPIT_URL'], 'Set AUTH_MAILPIT_URL to enable Mailpit.');
    }
    // Mailpit shows every message, sign-in codes included, to anyone who can reach it.
    if (!isLocalService(new URL(value.AUTH_MAILPIT_URL).hostname)) {
      throw new ConfigError(
        ['AUTH_MAILPIT_URL'],
        'Mailpit must run on this machine or its container network.',
      );
    }
  }
  if (value.AUTH_MAIL_TRANSPORT === 'resend' && !value.RESEND_API_KEY) {
    throw new ConfigError(['RESEND_API_KEY'], 'Set RESEND_API_KEY to enable Resend.');
  }

  const apiOrigin = value.API_ORIGIN ? readOrigin('API_ORIGIN', value.API_ORIGIN) : appOrigin;
  if (apiOrigin.protocol !== 'https:' && !isLoopback(apiOrigin.hostname)) {
    throw new ConfigError(['API_ORIGIN'], 'API_ORIGIN must use HTTPS outside a loopback address.');
  }
  // The session cookie is Secure when the dashboard is served over HTTPS. The API that sets it
  // must then be HTTPS too, or the browser would refuse it.
  if (apiOrigin.protocol !== appOrigin.protocol) {
    throw new ConfigError(
      ['API_ORIGIN', 'APP_ORIGIN'],
      'API_ORIGIN and APP_ORIGIN must use the same protocol.',
    );
  }

  const publicOrigin = value.PUBLIC_ORIGIN
    ? readOrigin('PUBLIC_ORIGIN', value.PUBLIC_ORIGIN)
    : undefined;
  if (publicOrigin) {
    // Cookies ignore ports, so a different port alone would share the dashboard's cookies.
    if (publicOrigin.hostname === appOrigin.hostname) {
      throw new ConfigError(
        ['PUBLIC_ORIGIN'],
        'PUBLIC_ORIGIN must use a different host name from APP_ORIGIN.',
      );
    }
    // The API's host holds the session cookie, which forms must never receive.
    if (publicOrigin.hostname === apiOrigin.hostname) {
      throw new ConfigError(
        ['PUBLIC_ORIGIN'],
        'PUBLIC_ORIGIN must use a different host name from API_ORIGIN.',
      );
    }
    if (publicOrigin.protocol !== 'https:' && !isLocalHost(publicOrigin.hostname)) {
      throw new ConfigError(
        ['PUBLIC_ORIGIN'],
        'PUBLIC_ORIGIN must use HTTPS outside a local address.',
      );
    }
    if (!value.FORMS_SECRET) {
      throw new ConfigError(['FORMS_SECRET'], 'Set FORMS_SECRET before serving public forms.');
    }
  }

  const agreementKeys = ['TERMS_VERSION', 'TERMS_URL', 'DPA_VERSION', 'DPA_URL'] as const;
  const agreementSettings = agreementKeys.map((key) => value[key]);
  if (agreementSettings.some(Boolean) && !agreementSettings.every(Boolean)) {
    throw new ConfigError(
      agreementKeys,
      'Set TERMS_VERSION, TERMS_URL, DPA_VERSION and DPA_URL together.',
    );
  }
  if (Boolean(value.PRIVACY_VERSION) !== Boolean(value.PRIVACY_URL)) {
    throw new ConfigError(
      ['PRIVACY_VERSION', 'PRIVACY_URL'],
      'Set PRIVACY_VERSION and PRIVACY_URL together.',
    );
  }
  for (const [key, link] of [
    ['TERMS_URL', value.TERMS_URL],
    ['DPA_URL', value.DPA_URL],
    ['PRIVACY_URL', value.PRIVACY_URL],
  ] as const) {
    if (link) {
      const url = new URL(link);
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHost(url.hostname))) {
        throw new ConfigError([key], 'TERMS_URL, DPA_URL and PRIVACY_URL must use HTTPS.');
      }
    }
  }
  const agreements =
    value.TERMS_VERSION && value.TERMS_URL && value.DPA_VERSION && value.DPA_URL
      ? {
          termsVersion: value.TERMS_VERSION,
          termsUrl: value.TERMS_URL,
          dpaVersion: value.DPA_VERSION,
          dpaUrl: value.DPA_URL,
          summary: value.AGREEMENTS_SUMMARY ?? null,
        }
      : null;
  /** What a new account agrees to: the published Terms and Privacy Policy, or null until both are. */
  const accountAgreements =
    agreements && value.PRIVACY_VERSION && value.PRIVACY_URL
      ? {
          termsVersion: agreements.termsVersion,
          termsUrl: agreements.termsUrl,
          privacyVersion: value.PRIVACY_VERSION,
          privacyUrl: value.PRIVACY_URL,
        }
      : null;

  const transport = readDatabaseTransport(value.MONGODB_URI);
  const logLevel: LogLevel = value.LOG_LEVEL;

  return {
    log: { level: logLevel },
    http: { host: value.HOST, port: value.PORT, trustProxy: value.TRUST_PROXY },
    surfaces: {
      /** Where the dashboard is served: its links, redirects and the one origin CORS allows. */
      app: appOrigin,
      /** Where the dashboard calls the API: APP_ORIGIN unless API_ORIGIN names another. */
      api: apiOrigin,
      /** The dashboard calls the API on another origin, so the API answers with CORS. */
      crossOrigin: apiOrigin.origin !== appOrigin.origin,
      public: publicOrigin,
      formsSecret: value.FORMS_SECRET,
      /**
       * The dashboard is served to this machine only (a loopback or .localhost origin), so
       * nothing it shows reaches anyone else. Test and example domains may then be added, and a
       * verified domain may frame forms over plain HTTP, as a developer's own site would.
       */
      localInstance: isLocalHost(appOrigin.hostname),
    },
    database: {
      uri: value.MONGODB_URI,
      name: value.MONGODB_DATABASE,
      hosts: transport.hosts,
      tls: transport.tls,
    },
    mail: {
      transport: value.AUTH_MAIL_TRANSPORT,
      sender,
      mailpitUrl: value.AUTH_MAILPIT_URL,
      resendApiKey: value.RESEND_API_KEY,
      notifications: value.NOTIFICATION_EMAIL === 'on',
    },
    identity: {
      codeSecret: value.AUTH_CODE_SECRET,
      oidc:
        issuer && value.OIDC_CLIENT_ID && value.OIDC_CLIENT_SECRET
          ? {
              issuer,
              clientId: value.OIDC_CLIENT_ID,
              clientSecret: value.OIDC_CLIENT_SECRET,
              /** Plain HTTP is allowed only for an issuer on this machine (a test provider). */
              insecureLoopback: issuer.protocol === 'http:',
            }
          : undefined,
    },
    jobs: { runner: value.JOB_RUNNER === 'on' },
    limits: {
      seats: value.DEFAULT_ORGANIZATION_SEATS,
      websites: value.DEFAULT_WORKSPACE_WEBSITES,
    },
    audit: { retentionDays: value.AUDIT_RETENTION_DAYS },
    agreements,
    accountAgreements,
  };
};

export type Config = ReturnType<typeof readConfig>;
export const CONFIG = Symbol('configuration');
