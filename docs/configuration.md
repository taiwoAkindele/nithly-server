# Configuration

The server reads its configuration from the environment once, at startup, and validates it (`src/config/config.ts`). A problem stops startup with exit code 1 and a log line naming the variables involved, never their values (`event: startup_failed`, `reason: config_invalid`). The rest of the code reads typed sections, never variable names.

## Principles

- **The same rules everywhere.** Nithly never reads `NODE_ENV`, and nothing follows from a deployment's name. A deployment is a set of values: any database name, host names and ports. There is no deployment ID, no "protected" flag and no migration switch. The server image doesn't set `NODE_ENV` either. A deployment sets it in its environment, normally to `production`, for the libraries that read it.
- **Local allowances follow from addresses.** A few conveniences for a developer's machine depend on technical facts about the configured addresses, and those facts mean the traffic never leaves the machine:
  - plain HTTP on a loopback origin;
  - Mailpit on this machine or its container network;
  - a database without TLS when every host is local.

  A label can never turn them on.

- **Secure by default.** Notification email is off and no proxy is trusted until you configure them. Public forms are served only once `PUBLIC_ORIGIN` is set. Analytics is off unless `VISIT_ANALYTICS=on`.
- **Secrets come from the environment.** Use `.env` (gitignored) for development, and a secret store or the platform's environment for deployments. Never pass a secret on a command line, commit it to the repository, or let it reach a log.

## Variables

### HTTP and hosts

| Variable        | Default      | Rules                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HOST`          | `127.0.0.1`  | The listen address. Containers use `0.0.0.0`.                                                                                                                                                                                                                                                                                                                                                                                      |
| `PORT`          | `3000`       | 0–65535.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `APP_ORIGIN`    | required     | The dashboard's origin, for example `https://app.example.com`, with no path. It must use HTTPS unless it is a loopback address. Dashboard writes must carry exactly this `Origin`. Links in email and redirects after sign-in go here.                                                                                                                                                                                             |
| `API_ORIGIN`    | `APP_ORIGIN` | Where the dashboard calls the API, for example `https://api.example.com`: the dashboard's `VITE_API_ORIGIN`. Dashboard requests are then answered on this host only, with CORS for `APP_ORIGIN` alone. It must use HTTPS unless it is a loopback address, the same protocol as `APP_ORIGIN`, and a host name other than `PUBLIC_ORIGIN`'s. Unset: the API shares `APP_ORIGIN`, and the dashboard's host must forward `/api` to it. |
| `PUBLIC_ORIGIN` | unset        | The public forms host. It must use a different host name from `APP_ORIGIN`, because cookies ignore ports. It must use HTTPS unless it is a local name (loopback or `*.localhost`). While it is unset, the server serves no public routes.                                                                                                                                                                                          |
| `FORMS_SECRET`  | unset        | 64 hex characters that sign form attempt tokens. Required with `PUBLIC_ORIGIN`.                                                                                                                                                                                                                                                                                                                                                    |
| `TRUST_PROXY`   | `false`      | Which proxies' `X-Forwarded-*` headers are believed. See the next table.                                                                                                                                                                                                                                                                                                                                                           |

HTTPS origins get HSTS on their host. Session cookies are set by the API's host, host-only, and are `Secure` and `__Host-` prefixed whenever it uses HTTPS.

**The dashboard on another origin (`API_ORIGIN`).** The browser calls the API directly:

- **Same site.** Put both on one registrable domain, such as `app.example.com` and `api.example.com`, or two ports of `localhost` locally. The session cookie is `SameSite=Lax`, so browsers send it only to the same site. The server can't check this, because it would need the public suffix list. A dashboard on another site signs in and then appears signed out.
- **CORS answers `APP_ORIGIN` exactly.** It allows credentials, the methods the dashboard uses and `Content-Type`, and sets `Vary: Origin`. Any other origin gets no CORS header, and its preflight a 403. Errors carry the headers, so the dashboard can read why a request failed. The forms host never answers with CORS.
- **CORS grants reading, nothing more.** Writes still need exactly `Origin: APP_ORIGIN`, and every route its session and permission checks.
- **Sign-in with an identity provider returns to the API's host:** `<API_ORIGIN>/api/v1/auth/callback`. The server then redirects to the dashboard.

`TRUST_PROXY` takes one of these forms:

| Form                                                | Meaning                                                                                                                                       |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `false`                                             | No proxy is trusted. Requests are taken as they arrive. This is the default.                                                                  |
| `1` to `3`                                          | Believe that many hops. Use this only where every connection reaches the server through exactly that many proxies.                            |
| A comma-separated list of addresses and CIDR ranges | Believe only those proxies. The list may include `loopback`, `linklocal` and `uniquelocal`. A range covering every address (`/0`) is refused. |
| `true`                                              | Refused: it would believe any client.                                                                                                         |

Host routing (dashboard or public), client addresses for rate limits, and correlation IDs from proxies all depend on this setting. A request whose forwarded host isn't one of the two origins gets nothing. An internal host name doesn't make a request trusted.

If the two hosts reach the server through different numbers of proxies, use the address ranges of the proxies, never a hop count. A count that fits the longer route lets visitors on the shorter one choose their own address ([deployment.md](deployment.md#host-names-and-routing)).

**On Render it is `3`,** measured on 31 December 2026 ([runbooks/vercel-render-atlas.md](runbooks/vercel-render-atlas.md#client-addresses)). `uniquelocal` is wrong there: every visitor would share one allowance.

### Database

| Variable           | Default  | Rules                                                                                                                                                                                                                  |
| ------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MONGODB_URI`      | required | `mongodb://` or `mongodb+srv://`, pointing at a replica set. It must use TLS that verifies certificates unless every host is on this machine or its container network. Credentials go in the URI, from a secret store. |
| `MONGODB_DATABASE` | required | Any valid MongoDB database name. The name decides nothing else.                                                                                                                                                        |

At startup the server reviews the database user's effective privileges, and warns (`database_privileges_broad`) when they exceed reading and writing its own database. The check reports a problem and never refuses to start. See [deployment.md](deployment.md#database-users).

### Background work and email

| Variable              | Default | Rules                                                                                                                                                                                                                                                       |
| --------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `JOB_RUNNER`          | `on`    | `on` runs background jobs in this process: team notifications, contacts and imports, and the hourly sweeps, which **permanently delete expired responses and contacts deleted 30 days ago**. Use `off` for a process that must not send or delete anything. |
| `JOB_CONCURRENCY`     | `4`     | 1–32. Jobs run at once in this process.                                                                                                                                                                                                                     |
| `JOB_POLL_MS`         | `2000`  | 100–60,000. How often an idle process looks for work, in milliseconds.                                                                                                                                                                                      |
| `NOTIFICATION_EMAIL`  | `off`   | `on` sends team notification emails. While it is `off`, each email is recorded as skipped.                                                                                                                                                                  |
| `AUTH_MAIL_TRANSPORT` | unset   | `mailpit` or `resend`. Needs `AUTH_CODE_SECRET` and `AUTH_EMAIL_FROM`.                                                                                                                                                                                      |
| `AUTH_EMAIL_FROM`     | unset   | `address@example.com` or `Name <address@example.com>`.                                                                                                                                                                                                      |
| `AUTH_MAILPIT_URL`    | unset   | Required for `mailpit`, and must be on this machine or its container network, because Mailpit shows every message to anyone who can reach it.                                                                                                               |
| `RESEND_API_KEY`      | unset   | Required for `resend`.                                                                                                                                                                                                                                      |
| `AUTH_CODE_SECRET`    | unset   | 64 hex characters that protect the registration and password-reset links sent by email.                                                                                                                                                                     |

### Email from businesses

Confirmation emails to people who respond to a business's form ([runbooks/customer-email.md](runbooks/customer-email.md)). They are set up apart from Nithly's own email, so they can be slowed, stopped or moved to another provider account without touching sign-in. Unset, businesses can still write and turn on confirmations, workflows tag contacts, and the dashboard says that no emails are sent yet. Once set, sending also needs `support:email-sending --action start`, once.

| Variable                                   | Default | Rules                                                                                                                                      |
| ------------------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `CUSTOMER_EMAIL_TRANSPORT`                 | unset   | `mailpit` or `resend`. Needs `CUSTOMER_EMAIL_FROM`, `CUSTOMER_EMAIL_SECRET` and `PUBLIC_ORIGIN`.                                           |
| `CUSTOMER_EMAIL_FROM`                      | unset   | The address every business's emails come from, under the business's name. Use a subdomain of its own.                                      |
| `CUSTOMER_MAILPIT_URL`                     | unset   | Required for `mailpit`, and must be on this machine or its container network.                                                              |
| `CUSTOMER_RESEND_API_KEY`                  | unset   | Required for `resend`. A key that can only send, from this subdomain only.                                                                 |
| `CUSTOMER_RESEND_WEBHOOK_SECRET`           | unset   | `whsec_…`, required for `resend`: it proves the provider's reports. Several, separated by commas, while one is replaced.                   |
| `CUSTOMER_EMAIL_SECRET`                    | unset   | 64 hex characters that turn addresses into identifiers and sign stop links. To replace it, put the new one first and **keep the old one**. |
| `CUSTOMER_EMAIL_DAILY_LIMIT`               | `45`    | Emails a UTC day from all businesses. Keep it under the provider's plan: the rest is for sign-in and team email.                           |
| `CUSTOMER_EMAIL_MONTHLY_LIMIT`             | `1350`  | The same for a UTC month.                                                                                                                  |
| `CUSTOMER_EMAIL_WORKSPACE_DAILY_LIMIT`     | `200`   | One workspace's emails a day, unless support set its own.                                                                                  |
| `CUSTOMER_EMAIL_NEW_WORKSPACE_DAILY_LIMIT` | `50`    | The same in its first 7 days of sending.                                                                                                   |
| `CUSTOMER_EMAIL_PER_SECOND`                | `4`     | 1–1,000. Keep this, the next and sign-in email under the provider's limit for the account.                                                 |
| `NOTIFICATION_EMAIL_PER_SECOND`            | `3`     | The same for team notifications.                                                                                                           |

Support changes the first five limits, and every other one, without a restart ([runbooks/customer-email.md](runbooks/customer-email.md#limits)). What support sets wins over these. The defaults suit Resend's free plan: 100 emails a day, 3,000 a month, 10 requests a second.

How the account is divided between sign-in, security, notifications and this stream isn't a variable: support sets it while the server runs, and it starts out as the free plan.

### Safety ledger

A very small second database that remembers what a restored backup would undo ([runbooks/recovery.md](runbooks/recovery.md)). **Required wherever the database isn't on the same machine:** the server doesn't start there without all of these but `LEDGER_RETENTION_DAYS`. `CUSTOMER_EMAIL_TRANSPORT=resend` needs the first two everywhere. A free MongoDB cluster of its own is enough.

| Variable                  | Default | Rules                                                                                                                                                                                                                                                                                                                                   |
| ------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LEDGER_MONGODB_URI`      | unset   | As `MONGODB_URI`, but **on another cluster**, so that restoring one can't touch the other. On this machine it may be the same server, under another name. Needs the next.                                                                                                                                                               |
| `LEDGER_MONGODB_DATABASE` | unset   | Its database name. Never shared between deployments.                                                                                                                                                                                                                                                                                    |
| `LEDGER_RETENTION_DAYS`   | `90`    | 14–730. At least 14 days longer than `BACKUP_MAX_AGE_DAYS`.                                                                                                                                                                                                                                                                             |
| `LEDGER_SECRET`           | unset   | 64 hex characters. The key of the digests of people who opted out. Several, separated by commas, while it is being changed: the first is used, the others still recognised ([recovery.md](runbooks/recovery.md#the-ledger)). In a secret store, never beside the ledger. **If it is lost, opt-outs can't be put back after a restore.** |
| `LEDGER_OPT_OUTS`         | unset   | `on`: marketing opt-outs are kept as keyed digests. `off`: they aren't, and support can't tell after a restore who had unsubscribed. Either way nobody counts as subscribed after one until they agree anew. Has to be chosen, because whether the digests may be kept is a question for counsel.                                       |
| `BACKUP_MAX_AGE_DAYS`     | unset   | 1–35. The oldest backup, snapshot or export that anyone could put back. Check it with `pnpm support:backup-check`.                                                                                                                                                                                                                      |

### Sign-in

| Variable                                              | Default | Rules                                                                                                                              |
| ----------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | unset   | All three or none. The issuer must use HTTPS unless it is loopback (a test provider), and needs no credentials, query or fragment. |

### Product limits

Legal agreements (the service agreement, DPA and SLA) are completed at business onboarding, outside Nithly, and Nithly's own legal pages live on its website (owner decision, 2026-12-26). No setting here concerns them; the earlier `TERMS_*`, `DPA_*`, `PRIVACY_*` and `AGREEMENTS_SUMMARY` settings are no longer read.

| Variable                     | Default | Rules                                                   |
| ---------------------------- | ------- | ------------------------------------------------------- |
| `DEFAULT_ORGANIZATION_SEATS` | `5`     | 1–10,000. A workspace's own `seatLimit` overrides it.   |
| `DEFAULT_WORKSPACE_WEBSITES` | `10`    | 1–1,000. A workspace's own `websiteLimit` overrides it. |
| `AUDIT_RETENTION_DAYS`       | `365`   | 30–3,650.                                               |

### Analytics

| Variable                 | Default  | Notes                                                                                                                                                                                                                                                                                                                                              |
| ------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VISIT_ANALYTICS`        | `off`    | Serves the tracking script that collects, and accepts its events, on the public host. It needs `PUBLIC_ORIGIN`; without it, or when off, the dashboard leaves analytics out, and visitors can still withdraw and delete. **Off in production until Releases B and C are validated** (owner, 2027-01-01). See [api/analytics.md](api/analytics.md). |
| `ANALYTICS`              | –        | No longer read. Releases before migration `0018` read it and collect under older rules of consent. Keep it at `off` wherever one of them ran, so that a rollback collects nothing.                                                                                                                                                                 |
| `ANALYTICS_DAILY_EVENTS` | `100000` | Events per website per UTC day, unless the workspace has its own (`support:analytics-limit`).                                                                                                                                                                                                                                                      |
| `ANALYTICS_BATCH_EVENTS` | `20`     | 1–50 events per request.                                                                                                                                                                                                                                                                                                                           |
| `ANALYTICS_BATCH_BYTES`  | `8192`   | 1,024–32,768 bytes per request.                                                                                                                                                                                                                                                                                                                    |

### Logging

| Variable    | Default | Rules                                                                                                                                                                                   |
| ----------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LOG_LEVEL` | `info`  | `silent`, `error`, `warn`, `info` or `debug`. Logs are JSON lines on standard output without personal data ([architecture.md](architecture.md#logging)). No logging provider is needed. |

## Examples

A developer's machine, with Docker Compose:

```sh
APP_ORIGIN=http://localhost:5173
API_ORIGIN=http://localhost:3000
PUBLIC_ORIGIN=http://forms.localhost:3000
FORMS_SECRET=<64 hex>
MONGODB_URI=mongodb://mongo:27017/?replicaSet=nithly-marketing
MONGODB_DATABASE=nithly_marketing_dev
AUTH_MAIL_TRANSPORT=mailpit
AUTH_MAILPIT_URL=http://mailpit:8025
```

A deployment. The same variables apply; only the values differ:

```sh
APP_ORIGIN=https://app.example.com
API_ORIGIN=https://api.example.com
PUBLIC_ORIGIN=https://forms.example.com
FORMS_SECRET=<from the secret store>
TRUST_PROXY=<your host's proxies, tested: see above>
MONGODB_URI=mongodb+srv://<user>:<password>@cluster.example.net/?retryWrites=true
MONGODB_DATABASE=nithly_marketing
AUTH_MAIL_TRANSPORT=resend
AUTH_EMAIL_FROM=Nithly <notifications@example.com>
RESEND_API_KEY=<from the secret store>
AUTH_CODE_SECRET=<from the secret store>
```

Generate a 64-hex secret with:

```sh
node -e "console.log(crypto.randomBytes(32).toString('hex'))"
```
