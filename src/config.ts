import { z } from 'zod';

const environment = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  HOST: z.string().default('127.0.0.1'),
  APP_ORIGIN: z.url(),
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
  return { ...value, appOrigin, issuer, production, sender };
};

export type Config = ReturnType<typeof readConfig>;
export const CONFIG = Symbol('marketing configuration');
