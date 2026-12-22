import { z } from 'zod';

const environment = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  HOST: z.string().default('127.0.0.1'),
  APP_ORIGIN: z.url(),
  /**
   * Where public forms are served, on a different host name from the dashboard so the
   * dashboard's host-only session cookie is never sent there. Unset: no public routes.
   */
  PUBLIC_ORIGIN: z.url().optional(),
  /**
   * Proxies in front of the API whose X-Forwarded-* headers are believed: `false` (none, the
   * default), `loopback`, or a hop count. Host routing and rate limits depend on it.
   */
  TRUST_PROXY: z
    .enum(['false', 'loopback', '1', '2', '3'])
    .default('false')
    .transform((value) => {
      if (value === 'false') {
        return false as const;
      }
      if (value === 'loopback') {
        return 'loopback' as const;
      }
      return Number(value);
    }),
  /** Signs form attempt tokens (64 hex characters). Required with PUBLIC_ORIGIN. */
  FORMS_SECRET: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
  /** Run background jobs in this process. Off for processes that must not send anything. */
  JOB_RUNNER: z.enum(['on', 'off']).default('on'),
  /**
   * Email the team about new responses. Off by default, so a development server with a live
   * mail provider never emails real people by accident; deliveries are recorded as skipped.
   */
  NOTIFICATION_EMAIL: z.enum(['on', 'off']).default('off'),
  MONGODB_URI: z.string().regex(/^mongodb(?:\+srv)?:\/\//),
  MONGODB_DATABASE: z.string(),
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
});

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
    throw new Error('Invalid environment variables: AUTH_EMAIL_FROM');
  }
  return { email: parsed.data, name: name.trim() };
};

export const readConfig = (env: NodeJS.ProcessEnv = process.env) => {
  const result = environment.safeParse(env);
  if (!result.success) {
    const keys = [...new Set(result.error.issues.map((issue) => issue.path[0]))];
    throw new Error(`Invalid environment variables: ${keys.join(', ')}`);
  }
  const value = result.data;
  const sender = readSender(value.AUTH_EMAIL_FROM);
  const appOrigin = new URL(value.APP_ORIGIN);
  const issuer = value.OIDC_ISSUER ? new URL(value.OIDC_ISSUER) : undefined;
  const production = value.NODE_ENV === 'production';
  const databases = {
    development: 'nithly_marketing_dev',
    test: 'nithly_marketing_test',
    production: 'nithly_marketing_prod',
  };
  if (value.MONGODB_DATABASE !== databases[value.NODE_ENV]) {
    throw new Error('The target database must match the marketing environment.');
  }
  if (value.APP_ORIGIN !== appOrigin.origin || !['http:', 'https:'].includes(appOrigin.protocol)) {
    throw new Error('APP_ORIGIN must be a canonical HTTP(S) origin without a path.');
  }
  const loopback = (name: string) => ['localhost', '127.0.0.1', '[::1]'].includes(name);
  if (issuer || value.OIDC_CLIENT_ID || value.OIDC_CLIENT_SECRET) {
    if (!issuer || !value.OIDC_CLIENT_ID || !value.OIDC_CLIENT_SECRET) {
      throw new Error('Set all OIDC settings when enabling OIDC.');
    }
    if (
      issuer.username ||
      issuer.password ||
      issuer.search ||
      issuer.hash ||
      (issuer.protocol !== 'https:' &&
        (value.NODE_ENV !== 'test' || issuer.protocol !== 'http:' || !loopback(issuer.hostname)))
    ) {
      throw new Error('An HTTPS OIDC issuer is required outside loopback tests.');
    }
  }
  if (appOrigin.protocol !== 'https:' && (production || !loopback(appOrigin.hostname))) {
    throw new Error('APP_ORIGIN must use HTTPS outside loopback development and tests.');
  }
  if (value.AUTH_MAIL_TRANSPORT === 'mailpit' && production) {
    throw new Error('Mailpit is only available in development and test environments.');
  }
  if (value.AUTH_MAIL_TRANSPORT && (!value.AUTH_CODE_SECRET || !sender)) {
    throw new Error(
      'Configure AUTH_CODE_SECRET and AUTH_EMAIL_FROM before enabling account email.',
    );
  }
  if (value.AUTH_MAIL_TRANSPORT === 'mailpit' && !value.AUTH_MAILPIT_URL) {
    throw new Error('Set AUTH_MAILPIT_URL to enable Mailpit.');
  }
  if (value.AUTH_MAIL_TRANSPORT === 'resend' && !value.RESEND_API_KEY) {
    throw new Error('Set RESEND_API_KEY to enable Resend.');
  }
  const publicOrigin = value.PUBLIC_ORIGIN ? new URL(value.PUBLIC_ORIGIN) : undefined;
  if (publicOrigin) {
    if (
      value.PUBLIC_ORIGIN !== publicOrigin.origin ||
      !['http:', 'https:'].includes(publicOrigin.protocol)
    ) {
      throw new Error('PUBLIC_ORIGIN must be a canonical HTTP(S) origin without a path.');
    }
    // Cookies ignore ports, so a different port alone would share the dashboard's cookies.
    if (publicOrigin.hostname === appOrigin.hostname) {
      throw new Error('PUBLIC_ORIGIN must use a different host name from APP_ORIGIN.');
    }
    if (publicOrigin.protocol !== 'https:' && (production || !isLocalHost(publicOrigin.hostname))) {
      throw new Error('PUBLIC_ORIGIN must use HTTPS outside local development and tests.');
    }
    if (!value.FORMS_SECRET) {
      throw new Error('Set FORMS_SECRET before serving public forms.');
    }
  }
  const agreementSettings = [
    value.TERMS_VERSION,
    value.TERMS_URL,
    value.DPA_VERSION,
    value.DPA_URL,
  ];
  if (agreementSettings.some(Boolean) && !agreementSettings.every(Boolean)) {
    throw new Error('Set TERMS_VERSION, TERMS_URL, DPA_VERSION and DPA_URL together.');
  }
  for (const link of [value.TERMS_URL, value.DPA_URL]) {
    if (link && production && new URL(link).protocol !== 'https:') {
      throw new Error('TERMS_URL and DPA_URL must use HTTPS in production.');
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
  return { ...value, appOrigin, publicOrigin, issuer, production, sender, agreements };
};

/** Loopback, or a name under .localhost, which browsers resolve to this machine. */
const isLocalHost = (hostname: string) =>
  ['localhost', '127.0.0.1', '[::1]'].includes(hostname) || hostname.endsWith('.localhost');

export type Config = ReturnType<typeof readConfig>;
export const CONFIG = Symbol('marketing configuration');
