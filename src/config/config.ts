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

/** One secret, or several separated by commas. The first is the one in use. */
const secrets = (pattern: RegExp) =>
  z
    .string()
    .optional()
    .transform((value, context) => {
      const list = (value ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
      if (!list.every((entry) => pattern.test(entry))) {
        context.addIssue({ code: 'custom', message: 'Invalid secret' });
        return z.NEVER;
      }
      return list;
    });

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
  /** Jobs this process runs at once. */
  JOB_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  /** How often an idle process looks for due work. A busy one takes the next job at once. */
  JOB_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(2_000),
  /**
   * Email the team about new responses. Off by default, so a server with a live mail provider
   * never emails real people by accident; deliveries are recorded as skipped.
   */
  NOTIFICATION_EMAIL: z.enum(['on', 'off']).default('off'),
  MONGODB_URI: z.string().regex(/^mongodb(?:\+srv)?:\/\//),
  MONGODB_DATABASE: databaseName,
  /**
   * The safety ledger: a small second database that outlives this one. It remembers what a
   * backup of the main database would forget (who asked to stop, which keys were revoked), so a
   * restore is noticed and put right. Keep it on another cluster, for one deployment only.
   */
  LEDGER_MONGODB_URI: z
    .string()
    .regex(/^mongodb(?:\+srv)?:\/\//)
    .optional(),
  LEDGER_MONGODB_DATABASE: databaseName.optional(),
  /** How long it remembers. Longer than the oldest backup anyone could restore. */
  LEDGER_RETENTION_DAYS: z.coerce.number().int().min(14).max(730).default(90),
  /**
   * Turns the marketing opt-outs in the ledger into identifiers nobody can guess. 64 hex
   * characters, in neither database. Replaced like CUSTOMER_EMAIL_SECRET: the new one first.
   */
  LEDGER_SECRET: secrets(/^[a-f0-9]{64}$/i),
  /**
   * Whether the ledger keeps who unsubscribed, as such identifiers. A legal decision, so a
   * deployment has to make it. Off: after a restore, no marketing consent counts until the
   * business has confirmed it.
   */
  LEDGER_OPT_OUTS: z.enum(['on', 'off']).optional(),
  /** The oldest backup, snapshot or export that anyone could put back, in days. */
  BACKUP_MAX_AGE_DAYS: z.coerce.number().int().min(1).max(35).optional(),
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
  /**
   * Email from businesses to people who respond to their forms (automation). It is set up on its
   * own, apart from account email, so it can be turned off, slowed or moved to another provider
   * account without touching sign-in. Unset: this server doesn't send such email.
   */
  CUSTOMER_EMAIL_TRANSPORT: z.enum(['mailpit', 'resend']).optional(),
  CUSTOMER_EMAIL_FROM: z.string().trim().max(320).optional(),
  CUSTOMER_MAILPIT_URL: z.url().optional(),
  CUSTOMER_RESEND_API_KEY: z.string().min(1).optional(),
  /** Verifies what the provider reports. Several, separated by commas, while one is replaced. */
  CUSTOMER_RESEND_WEBHOOK_SECRET: secrets(/^whsec_[A-Za-z0-9+/]{24,}={0,2}$/),
  /**
   * Turns addresses into identifiers that can't be guessed, and signs the links that stop these
   * emails. 64 hex characters. To replace it, put the new one first and keep the old ones after
   * it, separated by commas: who has stopped is still found by them.
   */
  CUSTOMER_EMAIL_SECRET: secrets(/^[a-f0-9]{64}$/i),
  /**
   * The most this stream may send across all workspaces in a UTC day and month. Set them below
   * what the provider account allows: the difference is what sign-in and team email can count on.
   */
  CUSTOMER_EMAIL_DAILY_LIMIT: z.coerce.number().int().min(1).max(10_000_000).default(45),
  CUSTOMER_EMAIL_MONTHLY_LIMIT: z.coerce.number().int().min(1).max(100_000_000).default(1_350),
  /** What one workspace may send in a UTC day, unless support set its own limit. */
  CUSTOMER_EMAIL_WORKSPACE_DAILY_LIMIT: z.coerce.number().int().min(1).max(1_000_000).default(200),
  /** The same for a workspace's first days of sending. */
  CUSTOMER_EMAIL_NEW_WORKSPACE_DAILY_LIMIT: z.coerce
    .number()
    .int()
    .min(1)
    .max(1_000_000)
    .default(50),
  /** Emails a second, under the provider account's own limit, which all streams share. */
  CUSTOMER_EMAIL_PER_SECOND: z.coerce.number().int().min(1).max(1_000).default(4),
  NOTIFICATION_EMAIL_PER_SECOND: z.coerce.number().int().min(1).max(1_000).default(3),
  DEFAULT_ORGANIZATION_SEATS: z.coerce.number().int().min(1).max(10_000).default(5),
  /** Websites a workspace may keep active unless its own websiteLimit says otherwise. */
  DEFAULT_WORKSPACE_WEBSITES: z.coerce.number().int().min(1).max(1_000).default(10),
  /**
   * Website analytics: the tracking script, its event ingest and traffic reports. Off unless a
   * deployment turns it on. It runs only where PUBLIC_ORIGIN is set, because the script and its
   * ingest are served there; without it, each website's Analytics panel says so.
   *
   * Earlier releases read ANALYTICS instead, and collect under older rules of consent. That one
   * stays off for good, so a rollback collects nothing.
   */
  VISIT_ANALYTICS: z.enum(['on', 'off']).default('off'),
  /** Analytics events a website may send per day, unless it or its workspace has its own number. */
  ANALYTICS_DAILY_EVENTS: z.coerce.number().int().min(100).max(100_000_000).default(10_000),
  /** Events and bytes one analytics request may carry. */
  ANALYTICS_BATCH_EVENTS: z.coerce.number().int().min(1).max(50).default(20),
  ANALYTICS_BATCH_BYTES: z.coerce.number().int().min(1_024).max(32_768).default(8_192),
  /** How long audit events are kept before MongoDB removes them. */
  AUDIT_RETENTION_DAYS: z.coerce.number().int().min(30).max(3_650).default(365),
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

const readSender = (key: string, value?: string) => {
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
    throw new ConfigError([key], `Invalid environment variables: ${key}`);
  }
  return { email: parsed.data, name: name.trim() };
};

/** Mailpit shows every message, sign-in codes included, to anyone who can reach it. */
const requireLocalMailpit = (key: string, value: string | undefined) => {
  if (!value) {
    throw new ConfigError([key], `Set ${key} to enable Mailpit.`);
  }
  if (!isLocalService(new URL(value).hostname)) {
    throw new ConfigError([key], 'Mailpit must run on this machine or its container network.');
  }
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
export const readDatabaseTransport = (uri: string, key = 'MONGODB_URI') => {
  const [, srv, hostList = '', query = ''] =
    /^mongodb(\+srv)?:\/\/(?:[^@/?]*@)?([^/?]*)[^?]*(?:\?(.*))?$/.exec(uri) ?? [];
  const hosts = hostList
    .split(',')
    .filter(Boolean)
    .map((host) => (host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0]))
    .filter((host): host is string => Boolean(host));
  if (hosts.length === 0) {
    throw new ConfigError([key], `${key} must name at least one host.`);
  }
  const options = new Map(
    [...new URLSearchParams(query)].map(([name, value]) => [
      name.toLowerCase(),
      value.toLowerCase(),
    ]),
  );
  const local = !srv && hosts.every(isLocalService);
  if (!local) {
    if (options.get('tls') === 'false' || options.get('ssl') === 'false') {
      throw new ConfigError(
        [key],
        `${key} must use TLS unless every host is on this machine or its container network.`,
      );
    }
    const weakened = ['tlsinsecure', 'tlsallowinvalidcertificates', 'tlsallowinvalidhostnames'];
    if (weakened.some((name) => options.get(name) === 'true')) {
      throw new ConfigError([key], `${key} must verify the server’s certificate.`);
    }
  }
  return { hosts, tls: !local };
};

/**
 * The safety ledger's own connection. It is there for the day the main database is replaced, so
 * it can't be the same one, nor share its cluster anywhere but on a developer's machine.
 */
const readLedger = (
  uri: string | undefined,
  name: string | undefined,
  main: { name: string; hosts: readonly string[] },
) => {
  const keys = ['LEDGER_MONGODB_URI', 'LEDGER_MONGODB_DATABASE'];
  if (!uri && !name) {
    return undefined;
  }
  if (!uri || !name) {
    throw new ConfigError(keys, 'Set LEDGER_MONGODB_URI and LEDGER_MONGODB_DATABASE together.');
  }
  const { hosts, tls } = readDatabaseTransport(uri, 'LEDGER_MONGODB_URI');
  const shared = hosts.some((host) => main.hosts.includes(host));
  if (shared && (tls || name === main.name)) {
    throw new ConfigError(
      keys,
      'The ledger must be on a different cluster from MONGODB_URI, so a restore can’t touch it.',
    );
  }
  return { uri, name, hosts, tls };
};

/** Between the oldest backup and what the ledger forgets, for the time a recovery takes. */
const ledgerMarginDays = 14;

/** What the ledger must be told where real data is at stake, and may be told anywhere. */
const readLedgerTerms = (
  value: z.infer<typeof environment>,
  { deployed, ledger }: { deployed: boolean; ledger: boolean },
) => {
  const { LEDGER_SECRET: secrets, LEDGER_OPT_OUTS: optOuts, BACKUP_MAX_AGE_DAYS: age } = value;
  if (deployed) {
    const missing = [
      ...(ledger ? [] : ['LEDGER_MONGODB_URI', 'LEDGER_MONGODB_DATABASE']),
      ...(age === undefined ? ['BACKUP_MAX_AGE_DAYS'] : []),
      ...(optOuts === undefined ? ['LEDGER_OPT_OUTS'] : []),
    ];
    if (missing.length > 0) {
      // A backup has forgotten who was deleted and who unsubscribed. Without these, nobody could
      // tell after a restore.
      throw new ConfigError(
        missing,
        `Set ${missing.join(', ')}: a database that isn’t on this machine needs the safety ledger.`,
      );
    }
  }
  if ((deployed || optOuts === 'on') && ledger && secrets.length === 0) {
    throw new ConfigError(['LEDGER_SECRET'], 'Set LEDGER_SECRET to use the safety ledger.');
  }
  if (age !== undefined && value.LEDGER_RETENTION_DAYS < age + ledgerMarginDays) {
    throw new ConfigError(
      ['LEDGER_RETENTION_DAYS', 'BACKUP_MAX_AGE_DAYS'],
      `LEDGER_RETENTION_DAYS must be at least ${ledgerMarginDays} days longer than BACKUP_MAX_AGE_DAYS.`,
    );
  }
  return {
    optOuts: ledger && secrets.length > 0 && optOuts !== 'off',
    secrets,
    backupMaxAgeDays: age,
  };
};

export const readConfig = (env: NodeJS.ProcessEnv = process.env) => {
  const result = environment.safeParse(env);
  if (!result.success) {
    const keys = [...new Set(result.error.issues.map((issue) => String(issue.path[0])))];
    throw new ConfigError(keys, `Invalid environment variables: ${keys.join(', ')}`);
  }
  const value = result.data;
  const sender = readSender('AUTH_EMAIL_FROM', value.AUTH_EMAIL_FROM);
  const customerSender = readSender('CUSTOMER_EMAIL_FROM', value.CUSTOMER_EMAIL_FROM);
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
    requireLocalMailpit('AUTH_MAILPIT_URL', value.AUTH_MAILPIT_URL);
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

  if (value.CUSTOMER_EMAIL_TRANSPORT) {
    if (!customerSender || value.CUSTOMER_EMAIL_SECRET.length === 0 || !publicOrigin) {
      throw new ConfigError(
        ['CUSTOMER_EMAIL_FROM', 'CUSTOMER_EMAIL_SECRET', 'PUBLIC_ORIGIN'],
        'Configure CUSTOMER_EMAIL_FROM, CUSTOMER_EMAIL_SECRET and PUBLIC_ORIGIN before enabling customer email.',
      );
    }
    if (value.CUSTOMER_EMAIL_TRANSPORT === 'mailpit') {
      requireLocalMailpit('CUSTOMER_MAILPIT_URL', value.CUSTOMER_MAILPIT_URL);
    } else if (
      !value.CUSTOMER_RESEND_API_KEY ||
      value.CUSTOMER_RESEND_WEBHOOK_SECRET.length === 0
    ) {
      // Without its reports, nobody would learn of bounces or complaints until it was too late.
      throw new ConfigError(
        ['CUSTOMER_RESEND_API_KEY', 'CUSTOMER_RESEND_WEBHOOK_SECRET'],
        'Set CUSTOMER_RESEND_API_KEY and CUSTOMER_RESEND_WEBHOOK_SECRET to send customer email through Resend.',
      );
    }
  }

  const transport = readDatabaseTransport(value.MONGODB_URI);
  const ledger = readLedger(value.LEDGER_MONGODB_URI, value.LEDGER_MONGODB_DATABASE, {
    name: value.MONGODB_DATABASE,
    hosts: transport.hosts,
  });
  const terms = readLedgerTerms(value, { deployed: transport.tls, ledger: ledger !== undefined });
  if (value.CUSTOMER_EMAIL_TRANSPORT === 'resend' && !ledger) {
    // A restored backup has forgotten who asked to stop. Without this, nobody could tell.
    throw new ConfigError(
      ['LEDGER_MONGODB_URI', 'LEDGER_MONGODB_DATABASE'],
      'Set LEDGER_MONGODB_URI and LEDGER_MONGODB_DATABASE to send customer email through Resend.',
    );
  }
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
    safety: {
      ledger,
      retentionDays: value.LEDGER_RETENTION_DAYS,
      /** The ledger keeps marketing opt-outs. Without them, a restore ends all marketing consent. */
      optOuts: terms.optOuts,
      /** The first is used; the others are still recognised. */
      secrets: terms.secrets,
      backupMaxAgeDays: terms.backupMaxAgeDays,
      /** Off in tools: they read what the servers wrote, and never look after it themselves. */
      watch: true,
    },
    mail: {
      transport: value.AUTH_MAIL_TRANSPORT,
      sender,
      mailpitUrl: value.AUTH_MAILPIT_URL,
      resendApiKey: value.RESEND_API_KEY,
      notifications: value.NOTIFICATION_EMAIL === 'on',
      notificationsPerSecond: value.NOTIFICATION_EMAIL_PER_SECOND,
    },
    customerEmail: {
      transport: value.CUSTOMER_EMAIL_TRANSPORT,
      /** What it is set up with, which a tool can read although it never sends. */
      provider: value.CUSTOMER_EMAIL_TRANSPORT,
      sender: customerSender,
      mailpitUrl: value.CUSTOMER_MAILPIT_URL,
      resendApiKey: value.CUSTOMER_RESEND_API_KEY,
      webhookSecrets: value.CUSTOMER_RESEND_WEBHOOK_SECRET,
      /** The first is used; the others are still recognised. */
      secrets: value.CUSTOMER_EMAIL_SECRET,
      perSecond: value.CUSTOMER_EMAIL_PER_SECOND,
      limits: {
        daily: value.CUSTOMER_EMAIL_DAILY_LIMIT,
        monthly: value.CUSTOMER_EMAIL_MONTHLY_LIMIT,
        workspaceDaily: value.CUSTOMER_EMAIL_WORKSPACE_DAILY_LIMIT,
        newWorkspaceDaily: value.CUSTOMER_EMAIL_NEW_WORKSPACE_DAILY_LIMIT,
      },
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
    jobs: {
      runner: value.JOB_RUNNER === 'on',
      concurrency: value.JOB_CONCURRENCY,
      pollMs: value.JOB_POLL_MS,
    },
    limits: {
      seats: value.DEFAULT_ORGANIZATION_SEATS,
      websites: value.DEFAULT_WORKSPACE_WEBSITES,
    },
    audit: { retentionDays: value.AUDIT_RETENTION_DAYS },
    analytics: {
      /** Analytics runs: switched on, with a public host to serve the script and its ingest. */
      enabled: value.VISIT_ANALYTICS === 'on' && publicOrigin !== undefined,
      /** Why analytics isn't running, shown on each website's Analytics panel. */
      problem:
        value.VISIT_ANALYTICS === 'off'
          ? ('switched_off' as const)
          : publicOrigin
            ? null
            : ('no_public_host' as const),
      dailyEvents: value.ANALYTICS_DAILY_EVENTS,
      batchEvents: value.ANALYTICS_BATCH_EVENTS,
      batchBytes: value.ANALYTICS_BATCH_BYTES,
    },
  };
};

export type Config = ReturnType<typeof readConfig>;
export const CONFIG = Symbol('configuration');
