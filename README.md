# Nithly Server

NestJS with Express and MongoDB for Nithly's marketing platform. The dashboard lives in the separate `nithly-web` repository. Shared validation schemas and response types live in `packages/contracts` and build with the server.

## Local development

Use Node 24+ and pnpm 12.26.0. Copy `.env.example` to `.env`. Set a dedicated MongoDB replica-set URI and OpenID Connect client credentials. Set `API_ORIGIN` to the origin the dashboard calls (its `VITE_API_ORIGIN`; `http://localhost:3000` locally). Then register the callback at that origin, for example `http://localhost:3000/api/v1/auth/callback`.

```powershell
pnpm.cmd install --frozen-lockfile
pnpm.cmd build
pnpm.cmd start
```

### With Docker, in watch mode

`docker compose up` starts MongoDB (a one-node replica set), Mailpit and the API. The API container builds the Dockerfile's `dev` stage and mounts `src/`, `packages/contracts/src/`, `test/` and `scripts/` from the checkout, read-only. `pnpm dev` (`scripts/dev.mjs`) compiles once, keeps `tsc --watch` running for the server and the contracts package, and restarts Node when compiled output changes. Saving a file restarts the API in about five seconds; the compiler polls for changes, because Docker Desktop on Windows doesn't always pass file events into containers. No extra packages are involved.

Rebuild the image only when `package.json` or the lockfile changes: `docker compose build api` (set `COMPOSE_BAKE=false` if Docker asks for extra file permissions). The production image is the Dockerfile's last stage and doesn't watch anything.

The API's job runner is on by default: it sends team notifications (if `NOTIFICATION_EMAIL=on`) and runs the hourly sweeps, which permanently delete expired responses and contacts deleted 30 days ago in the development database. Set `JOB_RUNNER=off` in `.env` to keep old local responses.

`pnpm dev` also works outside Docker, with `.env` pointing at a replica set.

`GET /api/v1/health/live` checks the process. `GET /api/v1/health/ready` checks MongoDB and that migrations are applied.

API writes require the configured dashboard `Origin`. For OpenID Connect, use a trusted HTTPS issuer that supports the authorization-code flow with PKCE, signed ID tokens and an `email_verified` claim.

### Configuration and deployment

Every deployment runs the same image, configured only by its environment. Nithly never reads `NODE_ENV`, and no database name, domain or behaviour follows from a deployment's name.

- [docs/configuration.md](docs/configuration.md) lists every variable and its rules.
- [docs/deployment.md](docs/deployment.md) is the provider-neutral hosting contract: hosts, proxy, headers, database users and processes.
- Pending migrations are applied automatically at startup, before the server reports ready ([runbook](docs/runbooks/migrations.md)).
- Use fresh MongoDB databases and credentials with no legacy access, separate OIDC clients per deployment, and keep environment values out of Git.

The current backend covers sign-in (OpenID Connect and password), Mongo-backed sessions, workspaces, owner, administrator and member roles with contact access per person, invitations, websites with DNS verification, and forms: drafts and immutable versions, hosted and embedded forms on a separate public host, intake with replay protection and spam signals, conversions, team notification emails, responses with CSV export, contacts built from responses with import and export, personal data requests, workspace privacy settings, a server-enforced gate on real collection, and automatic retention. Configuring an email sender and integrating the dashboard are separate from the backend checkout.

## Settings for forms

| Setting                | Purpose                                                                                                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PUBLIC_ORIGIN`        | Where hosted forms are served: a different host name from `APP_ORIGIN`, HTTPS outside local development. Unset, there are no public routes.                                                                                          |
| `FORMS_SECRET`         | 64 hex characters that sign form attempt tokens. Required with `PUBLIC_ORIGIN`.                                                                                                                                                      |
| `TRUST_PROXY`          | Which proxies' `X-Forwarded-*` headers are believed: `false`, a hop count of 1–3, or addresses and ranges ([configuration](docs/configuration.md)). Host routing and rate limits depend on it.                                       |
| `JOB_RUNNER`           | `on` (default) runs background jobs here: notifications, contacts and the hourly sweeps, which **permanently delete expired responses and contacts deleted 30 days ago**. `off` for a process that must not send or delete anything. |
| `NOTIFICATION_EMAIL`   | `off` (default) records team emails as skipped; `on` sends them through `AUTH_MAIL_TRANSPORT`.                                                                                                                                       |
| `AUDIT_RETENTION_DAYS` | How long audit events are kept (30–3,650, default 365).                                                                                                                                                                              |

## Maintenance and support commands

Each command:

- starts no HTTP server and no jobs, and sends no email;
- prints its target database first;
- changes nothing without `--apply`, and needs `--apply --confirm <database>` to make changes.

The support actions are audited with the actor `support`.

- `pnpm db:status` and `pnpm db:migrate`: migration history, and applying migrations ahead of a release or destructive ones by hand ([runbook](docs/runbooks/migrations.md)).

- `pnpm support:approve-collection`: exceptional cases only: flag a workspace for review, approve or reject the review, suspend or restore collection, always with a reason ([runbook](docs/runbooks/collection.md)). Workspaces activate themselves.
- `pnpm support:migrate-collection`: one-off move from support approval to self-service activation; suspends workspaces whose approval was withdrawn.
- `pnpm support:jobs`: the state of background jobs, and running failed ones again ([runbook](docs/runbooks/jobs.md)).
- `pnpm support:analytics-limit`: sets or removes the daily number of analytics events of one website, or of each website of a workspace ([runbook](docs/runbooks/analytics-limits.md)).
- `pnpm support:analytics-check`: whether the running deployment takes in visits, on every server. Required before and after a rollback ([deployment](docs/deployment.md#checking-that-analytics-is-off)).
- `pnpm support:analytics-paths`: counts, then with `--apply` cleans, the page addresses a website recorded earlier ([runbook](docs/runbooks/analytics-paths.md)).
- `pnpm support:email-sending`: who may email their respondents, limits, holds, and a stop for everyone ([runbook](docs/runbooks/customer-email.md)).
- `pnpm support:recovery`: whether this database was restored from a backup, and putting it right before anything runs ([runbook](docs/runbooks/recovery.md)).
- `pnpm support:backup-check`: whether any backup is kept longer than the safety ledger covers, from files exported from Atlas. It deletes nothing ([runbook](docs/runbooks/recovery.md#which-backups-may-be-used)).
- `pnpm support:clean-deliveries`: counts, then with `--apply` removes, team email delivery records whose response was deleted before deletion covered them. Run only with the owner's approval.
- `pnpm support:recover-domain`: moves a verified domain to the workspace that proves control of it ([runbook](docs/runbooks/domains.md)).
- `pnpm support:provision-synthetic`: creates the synthetic accounts and workspace for deployed browser checks. It accepts only reserved test addresses ([nithly-web/docs/deployed-testing.md](../nithly-web/docs/deployed-testing.md)).

## Documentation

Start with the [engineering standards](docs/engineering-standards.md), the one canonical list of rules for both repositories. Then: [architecture](docs/architecture.md), [configuration](docs/configuration.md), [deployment](docs/deployment.md), [authorization](docs/authorization.md), [privacy operations](docs/privacy-operations.md) and the [legal and organisational responsibilities](docs/legal-responsibilities.md) still open. APIs: [websites](docs/api/websites.md), [forms](docs/api/forms.md), [responses and personal data](docs/api/responses.md), [contacts](docs/api/contacts.md), [privacy](docs/api/privacy.md), [public forms](docs/api/public-forms.md). Runbooks: [migrations](docs/runbooks/migrations.md), [domains](docs/runbooks/domains.md), [collection approval](docs/runbooks/collection.md), [personal data requests](docs/runbooks/personal-data-requests.md), [retention](docs/runbooks/retention.md), [notifications](docs/runbooks/notifications.md), [background jobs](docs/runbooks/jobs.md), [email from businesses](docs/runbooks/customer-email.md), [putting back a backup](docs/runbooks/recovery.md). Evaluations: [capacity](docs/performance.md) and [spam protection](docs/spam-protection.md). The dashboard's product documents are in `nithly-web/docs/marketing`. The legacy `nithly-web/docs/PRD.md`, `SAD.md` and `SEC.md` describe the earlier product and are not marketing requirements.

## Browser tests

`nithly-web`'s `pnpm test:e2e` starts the `e2e` profile of `compose.yaml`: `mongo-e2e` (in memory), `mailpit-e2e` (port 8026) and `api-e2e` (port 3100, synthetic secrets, no `.env`), seeds it with `scripts/e2e-seed.mjs` (which refuses any other database), and removes it afterwards. A plain `docker compose up` never starts these services. The same browser suite can also check a running deployment without touching its database ([deployed testing](../nithly-web/docs/deployed-testing.md)).

## API contract

`pnpm build`, then `pnpm contract:export`, writes `contract/api-contract.json` from `packages/contracts`. CI runs `pnpm contract:check`. After a contract change, copy the file into `nithly-web/contract/`, where the dashboard's parity test compares it with the dashboard's own schemas.

## Integration checks

Set `MONGODB_URI` in a gitignored `.env.test` to a dedicated test replica set, then run `pnpm.cmd build` and `pnpm.cmd test:integration`. With the Docker stack: `docker compose run --rm --no-deps -e NITHLY_TEST_MAILPIT_URL=http://mailpit:8025 api sh -c "pnpm build && pnpm test:integration"`, which compiles and tests the mounted source. The suite writes only to `nithly_marketing_test` and starts a loopback identity provider for the test. CI provisions its own replica set for each run.
