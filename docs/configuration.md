# Configuration

The server reads its configuration from the environment once, at startup, and validates it (`src/config/config.ts`). A problem stops startup with exit code 1 and a log line naming the variables involved, never their values (`event: startup_failed`, `reason: config_invalid`). The rest of the code reads typed sections, never variable names.

## Principles

- **The same rules everywhere.** Nithly never reads `NODE_ENV`, and nothing follows from a deployment's name. A deployment is a set of values: any database name, host names and ports. There is no deployment ID, no "protected" flag and no migration switch. The server image doesn't set `NODE_ENV` either. A deployment sets it in its environment, normally to `production`, for the libraries that read it.
- **Local allowances follow from addresses.** A few conveniences for a developer's machine depend on technical facts about the configured addresses, and those facts mean the traffic never leaves the machine:
  - plain HTTP on a loopback origin;
  - Mailpit on this machine or its container network;
  - a database without TLS when every host is local.

  A label can never turn them on.

- **Secure by default.** Notification email is off and no proxy is trusted until you configure them. Public forms are served only once `PUBLIC_ORIGIN` is set.
- **Secrets come from the environment.** Use `.env` (gitignored) for development, and a secret store or the platform's environment for deployments. Never pass a secret on a command line, commit it to the repository, or let it reach a log.

## Variables

### HTTP and hosts

| Variable        | Default     | Rules                                                                                                                                                                                                                                     |
| --------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HOST`          | `127.0.0.1` | The listen address. Containers use `0.0.0.0`.                                                                                                                                                                                             |
| `PORT`          | `3000`      | 0–65535.                                                                                                                                                                                                                                  |
| `APP_ORIGIN`    | required    | The dashboard's origin, for example `https://app.example.com`, with no path. It must use HTTPS unless it is a loopback address. Dashboard writes must carry exactly this `Origin`.                                                        |
| `PUBLIC_ORIGIN` | unset       | The public forms host. It must use a different host name from `APP_ORIGIN`, because cookies ignore ports. It must use HTTPS unless it is a local name (loopback or `*.localhost`). While it is unset, the server serves no public routes. |
| `FORMS_SECRET`  | unset       | 64 hex characters that sign form attempt tokens. Required with `PUBLIC_ORIGIN`.                                                                                                                                                           |
| `TRUST_PROXY`   | `false`     | Which proxies' `X-Forwarded-*` headers are believed. See the next table.                                                                                                                                                                  |

HTTPS origins get HSTS on their host. Session cookies are `Secure` and `__Host-` prefixed whenever `APP_ORIGIN` uses HTTPS.

`TRUST_PROXY` takes one of these forms:

| Form                                                | Meaning                                                                                                                                       |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `false`                                             | No proxy is trusted. Requests are taken as they arrive. This is the default.                                                                  |
| `1` to `3`                                          | Believe that many hops. Use this only where every connection reaches the server through exactly that many proxies.                            |
| A comma-separated list of addresses and CIDR ranges | Believe only those proxies. The list may include `loopback`, `linklocal` and `uniquelocal`. A range covering every address (`/0`) is refused. |
| `true`                                              | Refused: it would believe any client.                                                                                                         |

Host routing (dashboard or public), client addresses for rate limits, and correlation IDs from proxies all depend on this setting. A request whose forwarded host isn't one of the two origins gets nothing. An internal host name doesn't make a request trusted.

If the two hosts reach the server through different numbers of proxies, use the address range of the proxy next to the server, never a hop count. A count that fits the longer route lets visitors on the shorter one choose their own address ([deployment.md](deployment.md#host-names-and-routing)).

### Database

| Variable           | Default  | Rules                                                                                                                                                                                                                  |
| ------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MONGODB_URI`      | required | `mongodb://` or `mongodb+srv://`, pointing at a replica set. It must use TLS that verifies certificates unless every host is on this machine or its container network. Credentials go in the URI, from a secret store. |
| `MONGODB_DATABASE` | required | Any valid MongoDB database name. The name decides nothing else.                                                                                                                                                        |

At startup the server reviews the database user's effective privileges, and warns (`database_privileges_broad`) when they exceed reading and writing its own database. The check reports a problem and never refuses to start. See [deployment.md](deployment.md#database-users).

### Background work and email

| Variable              | Default | Rules                                                                                                                                                                                                          |
| --------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `JOB_RUNNER`          | `on`    | `on` runs background jobs in this process: team notifications, and the hourly retention sweep, which **permanently deletes expired responses**. Use `off` for a process that must not send or delete anything. |
| `NOTIFICATION_EMAIL`  | `off`   | `on` sends team notification emails. While it is `off`, each email is recorded as skipped.                                                                                                                     |
| `AUTH_MAIL_TRANSPORT` | unset   | `mailpit` or `resend`. Needs `AUTH_CODE_SECRET` and `AUTH_EMAIL_FROM`.                                                                                                                                         |
| `AUTH_EMAIL_FROM`     | unset   | `address@example.com` or `Name <address@example.com>`.                                                                                                                                                         |
| `AUTH_MAILPIT_URL`    | unset   | Required for `mailpit`, and must be on this machine or its container network, because Mailpit shows every message to anyone who can reach it.                                                                  |
| `RESEND_API_KEY`      | unset   | Required for `resend`.                                                                                                                                                                                         |
| `AUTH_CODE_SECRET`    | unset   | 64 hex characters that protect the registration and password-reset links sent by email.                                                                                                                        |

### Sign-in

| Variable                                              | Default | Rules                                                                                                                              |
| ----------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | unset   | All three or none. The issuer must use HTTPS unless it is loopback (a test provider), and needs no credentials, query or fragment. |

### Product limits and agreements

| Variable                                               | Default | Rules                                                                                                                                                                                             |
| ------------------------------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DEFAULT_ORGANIZATION_SEATS`                           | `5`     | 1–10,000. A workspace's own `seatLimit` overrides it.                                                                                                                                             |
| `DEFAULT_WORKSPACE_WEBSITES`                           | `10`    | 1–1,000. A workspace's own `websiteLimit` overrides it.                                                                                                                                           |
| `AUDIT_RETENTION_DAYS`                                 | `365`   | 30–3,650.                                                                                                                                                                                         |
| `TERMS_VERSION`, `TERMS_URL`, `DPA_VERSION`, `DPA_URL` | unset   | All four or none, with HTTPS links (HTTP only on a local name). Until they are set, no workspace without an earlier acceptance can collect real responses. New versions never remove eligibility. |
| `AGREEMENTS_SUMMARY`                                   | unset   | Up to 500 characters, shown to owners.                                                                                                                                                            |

### Logging

| Variable    | Default | Rules                                                                                                                                                                                   |
| ----------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LOG_LEVEL` | `info`  | `silent`, `error`, `warn`, `info` or `debug`. Logs are JSON lines on standard output without personal data ([architecture.md](architecture.md#logging)). No logging provider is needed. |

## Examples

A developer's machine, with Docker Compose:

```sh
APP_ORIGIN=http://localhost:5173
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
PUBLIC_ORIGIN=https://forms.example.com
FORMS_SECRET=<from the secret store>
TRUST_PROXY=10.0.0.0/8
MONGODB_URI=mongodb+srv://<user>:<password>@cluster.example.net/?retryWrites=true
MONGODB_DATABASE=nithly_marketing
AUTH_MAIL_TRANSPORT=resend
AUTH_EMAIL_FROM=Nithly <notifications@example.com>
RESEND_API_KEY=<from the secret store>
AUTH_CODE_SECRET=<from the secret store>
TERMS_VERSION=2027-01
TERMS_URL=https://example.com/terms
DPA_VERSION=2027-01
DPA_URL=https://example.com/dpa
```

Generate a 64-hex secret with:

```sh
node -e "console.log(crypto.randomBytes(32).toString('hex'))"
```
