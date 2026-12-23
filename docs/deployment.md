# Deployment

Nithly doesn't depend on any hosting provider. This document is the contract a host must meet. Nothing here provisions infrastructure. Variables are described in [configuration.md](configuration.md), and the rules in [engineering-standards.md](engineering-standards.md). One layout that meets the contract, with Vercel, Render, MongoDB Atlas and Cloudflare, is set out step by step in [runbooks/vercel-render-atlas.md](runbooks/vercel-render-atlas.md).

## Artifacts

Every environment runs the same two artifacts, built once and promoted unchanged. Only the configuration differs between environments.

| Artifact                | Built by                                                | Holds                                                                                                                                                                                                                                                              |
| ----------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Server image            | `docker build --target production .` in `nithly-server` | Compiled output and production dependencies only. There are no sources, tests or dev tools, which CI checks. It runs as the `node` user and sets no `NODE_ENV`: the environment supplies it. The same image serves the API, a worker and the maintenance commands. |
| Dashboard files         | `pnpm build` in `nithly-web` (output in `dist/`)        | Static files with hashed asset names. The bundle reaches the API on the relative path `/api`, so it holds no environment-specific URL.                                                                                                                             |
| Dashboard header policy | `nithly-web/deploy/security-headers.json`               | The headers and cache rules every host serving the dashboard must apply.                                                                                                                                                                                           |

Each repository builds and is tested independently ([engineering-standards.md §7](engineering-standards.md#7-api-contract)).

## Hosting contract

### Host names and routing

There are two HTTPS host names on different hosts, for example `app.example.com` and `forms.example.com`. The API needs no host name of its own: the dashboard host's proxy may reach it at any address, such as a provider's service address or a name of its own like `api.example.com`, as long as it passes the original host on. Reached directly, such a name serves only the health checks.

| Host                           | Path                            | Goes to                                                                           |
| ------------------------------ | ------------------------------- | --------------------------------------------------------------------------------- |
| Dashboard (`APP_ORIGIN`)       | `/api/*`                        | The API, with the original `Host` (or `X-Forwarded-Host`) and `X-Forwarded-Proto` |
| Dashboard                      | `/assets/*`                     | The dashboard files                                                               |
| Dashboard                      | anything else                   | `index.html` (the dashboard routes in the browser)                                |
| Public forms (`PUBLIC_ORIGIN`) | every path                      | The API                                                                           |
| Health checks (internal)       | `/api/v1/health/live`, `/ready` | The API, on any host                                                              |

Requirements:

- **TLS terminates before the API.** Plain HTTP redirects to HTTPS, or isn't served at all.
- **Proxies are declared.** Set `TRUST_PROXY` to the proxy's addresses or ranges, or to its exact hop count. Forwarded headers from anyone else are ignored, and a request whose host is neither origin gets nothing. Reaching the API on an internal host name grants nothing, so don't route other traffic to it.
- **A hop count needs the same route for both hosts.** If the two hosts reach the API through different numbers of proxies, name the proxy next to the API by address or range instead. A count that fits the longer route lets visitors on the shorter one choose their own client address. The client address counted is then the outermost proxy that isn't declared. For example, with the dashboard behind a CDN that isn't declared, dashboard rate limits count that CDN's addresses ([runbooks/vercel-render-atlas.md](runbooks/vercel-render-atlas.md#client-addresses-and-what-to-resolve-before-production)).
- **The forms host never shares cookies with the dashboard.** It must be a different host name, not just a different port, and must not be a parent domain of the dashboard. The dashboard's session cookie is host-only (`__Host-`), and the public host drops and never sets cookies.
- **The proxy may rate-limit per client**, in front of the API's own limits.

### Headers

- **Dashboard files** get exactly the headers in `deploy/security-headers.json`:
  - the Content Security Policy;
  - HSTS, nosniff, frame denial and no referrer;
  - the permissions policy;
  - the cross-origin policies.

  The cache rules come from the same file: `/assets/` is immutable for a year, and everything else, including `index.html`, is `no-cache`. `pnpm headers:check <dashboard URL>` in `nithly-web` compares a deployment with the policy.

- **API and forms responses** carry the API's own headers (helmet), including each hosted form's `frame-ancestors`, which names the customer's verified domains. The proxy must not replace or add security headers on `/api/*` or on the forms host.

### Logs at the proxy

- Never log cookies, `Authorization` headers, request bodies or query strings. Sign-in callbacks carry codes in their query.
- Keep access logs no longer than the API's own logs need.
- The API writes JSON lines to standard output. Any collector works, and none is required.

### Database users

The server needs a MongoDB replica set, because transactions require one.

- **One application user** with read and write on its own database, plus index management on it. That covers both the application and its startup migrations. The server reviews the user's effective privileges at startup. It warns (`database_privileges_broad`) about any user without authentication, about any database other than its own, and about user or cluster administration.
- **Optionally, a separate migration user.** Run `pnpm db:migrate --apply --confirm <database>` with that user before starting the new version. The application then finds nothing pending and writes no schema changes, so its own user needs read and write only.

Encryption at rest, backups, their retention and the restore procedure belong to the database service. They are still open decisions ([nithly-web/docs/marketing/SEC.md](../../nithly-web/docs/marketing/SEC.md)).

### Processes

| Process          | Configuration                             | Notes                                                                                                                                         |
| ---------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| API              | `JOB_RUNNER=on` (default) or `off`        | Several instances may run behind the proxy.                                                                                                   |
| Worker, optional | Same image, `JOB_RUNNER=on`               | No public traffic. Then run the API instances with `JOB_RUNNER=off`. Any number of runners is safe, because jobs are claimed with leases.     |
| Maintenance      | Same image, `pnpm db:*`, `pnpm support:*` | No HTTP server and no jobs, and they send no email. A command shows a dry run first and needs `--apply --confirm <database>` to make changes. |

## Releasing a version

1. Build both artifacts from the reviewed commit. Then, in each repository's CI:
   - typecheck, lint, unit and integration tests;
   - the contract check;
   - the image check;
   - the header check.
2. Optionally, check the migrations a release would apply with `pnpm db:migrate` (a dry run) against the target, using the new image.
3. Start the new server version. Each instance validates its configuration, connects, takes the migration lock and applies pending migrations. It reports ready (`/api/v1/health/ready`) and starts serving and running jobs only once that is done. A failed migration stops the instance before it listens (exit code 1, `reason: migration_failed`), so it never reports ready while the previous version keeps serving. Restarting runs the migration again. See [runbooks/migrations.md](runbooks/migrations.md).
4. Publish the dashboard files. `index.html` is `no-cache`, so browsers pick up the new version on their next load.
5. Run the deployed verification ([nithly-web/docs/deployed-testing.md](../../nithly-web/docs/deployed-testing.md)) against the target.

**Rolling back.**

- **Server:** start the previous image. A version that finds migrations newer than itself ignores them. Migrations add before they remove, so the previous version keeps working.
- **Dashboard:** publish the previous files.

**Destructive migrations** never run at startup. Apply one by hand, after a backup, once no older version is running ([runbooks/migrations.md](runbooks/migrations.md)).

## Health

| Endpoint                   | Means                                                                                                                                     |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/health/live`  | The process is running.                                                                                                                   |
| `GET /api/v1/health/ready` | The database answers and this instance's migrations are applied. It returns 503 otherwise. Send traffic only to instances that are ready. |
