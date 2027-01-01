# Deployment

Nithly doesn't depend on any hosting provider. This document is the contract a host must meet. Nothing here provisions infrastructure. Variables are described in [configuration.md](configuration.md), and the rules in [engineering-standards.md](engineering-standards.md). One layout that meets the contract, with Vercel, Render, MongoDB Atlas and Cloudflare, is set out step by step in [runbooks/vercel-render-atlas.md](runbooks/vercel-render-atlas.md).

## Artifacts

The server image is built once and promoted unchanged: only its configuration differs between environments. The dashboard files are built for each environment, because the API's origin (`VITE_API_ORIGIN`) is built into them; everything else in them is the same.

| Artifact                | Built by                                                | Holds                                                                                                                                                                                                                                                              |
| ----------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Server image            | `docker build --target production .` in `nithly-server` | Compiled output and production dependencies only. There are no sources, tests or dev tools, which CI checks. It runs as the `node` user and sets no `NODE_ENV`: the environment supplies it. The same image serves the API, a worker and the maintenance commands. |
| Dashboard files         | `pnpm build` in `nithly-web` (output in `dist/`)        | Static files with hashed asset names. The bundle calls the API on `VITE_API_ORIGIN`, which the build requires and validates, and puts it in `index.html`'s connect policy. Nothing else in it depends on the environment.                                          |
| Dashboard header policy | `nithly-web/deploy/security-headers.json`               | The headers and cache rules every host serving the dashboard must apply.                                                                                                                                                                                           |

Each repository builds and is tested independently ([engineering-standards.md §7](engineering-standards.md#7-api-contract)).

## Hosting contract

### Host names and routing

There are three HTTPS host names, for example `app.example.com` (the dashboard's files), `api.example.com` (the API, `API_ORIGIN`) and `forms.example.com` (public forms). The browser calls the API directly, with CORS for the dashboard's origin. Put the dashboard and the API on one site, so the session cookie is sent ([configuration.md](configuration.md#http-and-hosts)).

Without `API_ORIGIN`, the API shares the dashboard's origin instead, and the dashboard's host must forward `/api/*` to it with the original `Host` (or a trusted `X-Forwarded-Host`). A host whose proxy can't pass the host on, such as Vercel in front of Render, needs `API_ORIGIN`.

| Host                           | Path                            | Goes to                                            |
| ------------------------------ | ------------------------------- | -------------------------------------------------- |
| Dashboard (`APP_ORIGIN`)       | `/assets/*`                     | The dashboard files                                |
| Dashboard                      | `/api/*`                        | Nothing (404). The dashboard has no API of its own |
| Dashboard                      | anything else                   | `index.html` (the dashboard routes in the browser) |
| API (`API_ORIGIN`)             | every path                      | The API                                            |
| Public forms (`PUBLIC_ORIGIN`) | every path                      | The API                                            |
| Health checks (internal)       | `/api/v1/health/live`, `/ready` | The API, on any host                               |

Requirements:

- **TLS terminates before the API.** Plain HTTP redirects to HTTPS, or isn't served at all.
- **Proxies are declared.** Set `TRUST_PROXY` to the proxy's addresses or ranges, or to its exact hop count. Forwarded headers from anyone else are ignored, and a request whose host is neither origin gets nothing. Reaching the API on an internal host name grants nothing, so don't route other traffic to it.
- **A hop count needs the same route for both hosts.** If the two hosts reach the API through different numbers of proxies, name the proxy next to the API by address or range instead. A count that fits the longer route lets visitors on the shorter one choose their own client address. The client address counted is then the outermost proxy that isn't declared. For example, with a host behind a CDN that isn't declared, its rate limits count that CDN's addresses ([runbooks/vercel-render-atlas.md](runbooks/vercel-render-atlas.md#client-addresses)).
- **The forms host never shares cookies with the dashboard.** It must be a host name other than the dashboard's and the API's, not just a different port, and must not be a parent domain of either. The session cookie is host-only (`__Host-`) on the API's host, and the public host drops and never sets cookies.
- **The proxy may rate-limit per client**, in front of the API's own limits.

### Headers

- **Dashboard files** get exactly the headers in `deploy/security-headers.json`:
  - the Content Security Policy;
  - HSTS, nosniff, frame denial and no referrer;
  - the permissions policy;
  - the cross-origin policies.

  The cache rules come from the same file: `/assets/` is immutable for a year, and everything else, including `index.html`, is `no-cache`. The header's `connect-src` allows HTTPS only; `index.html` narrows it to the dashboard's own origin and its API. `pnpm headers:check <dashboard URL> <API origin>` in `nithly-web` compares a deployment with both.

- **API and forms responses** carry the API's own headers (helmet), including each hosted form's `frame-ancestors`, which names the customer's verified domains. The proxy must not replace or add security headers on the API's host or the forms host, nor answer CORS itself.

### Logs at the proxy

- Never log cookies, `Authorization` headers, request bodies or query strings. Sign-in callbacks carry codes in their query.
- Keep access logs no longer than the API's own logs need.
- The API writes JSON lines to standard output. Any collector works, and none is required.

### Database users

The server needs a MongoDB replica set, because transactions require one.

- **One application user** with read and write on its own database, plus index management on it. That covers both the application and its startup migrations. The server reviews the user's effective privileges at startup. It warns (`database_privileges_broad`) about any user without authentication, about any database other than its own, and about user or cluster administration.
- **Optionally, a separate migration user.** Run `pnpm db:migrate --apply --confirm <database>` with that user before starting the new version. The application then finds nothing pending and writes no schema changes, so its own user needs read and write only.

Encryption at rest and backups belong to the database service. Backups are kept 35 days at most (owner decision, 2026-12-31): check it with `pnpm support:backup-check`. Putting a backup back is described in [runbooks/recovery.md](runbooks/recovery.md) ([nithly-web/docs/marketing/SEC.md](../../nithly-web/docs/marketing/SEC.md)).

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

- **Server:** start the previous image. A version that finds migrations newer than itself ignores them. Migrations add before they remove, so the previous version keeps working. **The exception is a release that raises the minimum release:** earlier ones then stop, on purpose (below).
- **Dashboard:** publish the previous files.

**Two versions at once.** Deploy the server before the dashboard: a new dashboard works with the previous server, but shows no availability or comparison until it is replaced. While both server versions run, or after a rollback, everything is still counted. Conversion rates say `processing` for reviews an older server made, for up to an hour, and start only after the last response one took ([api/campaigns.md](api/campaigns.md#how-much-of-the-period-a-number-covers)). Nothing has to be set or repaired by hand.

**Workflows while versions are mixed.** An older server takes responses but starts no workflows. The new one finds them within the hour, up to 3 days back, and runs those that were on. Emails that are over 12 hours late by then aren't sent. An older server that erases a response leaves its run, which holds no personal data and is removed within 6 days. After a rollback nothing runs until the new version is back; workflows keep their state.

**Adding confirmation emails for everyone and recovery (migrations `0015` and `0016`).** They add indexes and three small collections, and move the settings of confirmation emails and shared limits to new records. No customer record changes. Deploy the server before the dashboard: an older server refuses the sender name a new dashboard saves. Make the safety ledger first ([configuration.md](configuration.md#safety-ledger)). No confirmation is sent until `support:email-sending --action start`.

**Rolling back from it.** An earlier release finds confirmation emails paused, so it sends none; sign-in, team email and tags go on. Never resume them with an earlier release's own command ([runbooks/customer-email.md](runbooks/customer-email.md#rolling-back)). Once migration `0017` has run, this no longer applies: earlier releases don't run at all.

**Deletions that survive a restore (migration `0017`).** It adds one collection and indexes, and changes no customer record. It also stops every earlier release for good.

- **Before it:** make the safety ledger, set its variables ([configuration.md](configuration.md#safety-ledger)), and check the backups ([runbooks/recovery.md](runbooks/recovery.md#which-backups-may-be-used)). Without them the new server doesn't start, and the previous one goes on.
- **While it is deployed,** the previous server answers 503 from the moment the migration has run until the new one is ready, normally well under a minute. Forms say that nothing was saved. Choose a quiet time.
- **Rehearse it:** `node test/deployment-drill.mjs <a built checkout of the release in use>` does all of this with real servers on this machine, while responses keep arriving.
- **Give it a new database user,** and delete the old one once it runs. Releases from before recovery mode existed don't know the mark, and only that keeps them out.
- **Don't delete anything while it is deployed.** The previous server may go on for up to 10 seconds after the migration, by its old rules.
- **If the new server doesn't start,** nothing has changed for anyone until the migration's last step: the previous one goes on. Correct the setting, or deploy a corrected version. A server that was killed in the middle of the migration holds its lock for up to a minute; the next one waits, and finishes it.
- **Rolling back past it isn't possible.** Earlier servers answer 503 to everything. Fix forward, or put back a backup and go through recovery with this release. The dashboard may be rolled back freely.
- `ANALYTICS_ARRIVAL_CONTEXT` is no longer read. Remove it.

**Consented visits (migration `0018`).** It adds one small collection and indexes, and servers add another with a single document (`analytics_counting`). **It changes every website's record:** the choice whether visits are counted is copied to a new field, and the old field is switched off, because only earlier releases read it. A website whose owner switched counting off stays off. Running it again changes nothing.

- **Set `VISIT_ANALYTICS`**: it is off unless set to `on`. Keep `ANALYTICS=off` for good: only earlier releases read it.
- **There is no interruption.** The previous release goes on beside the new one, and takes forms. From the migration on it collects no visits.
- **Rolling back is possible,** to a release that knows migration `0017`. Forms, contacts, campaigns and reports work. It collects nothing and ties no response to a visit: its switch is off for every website, and it can't find visits by their digests. Two things only `ANALYTICS=off` covers: a website made while it runs, and an owner who switches counting on meanwhile.
- **A deletion of analytics that was waiting for the ledger** waits until this release is back.
- **A backup is put right only by a release that can repeat every deletion in the ledger.** From the first analytics deletion on, earlier releases refuse to finish a recovery, and no option overrides that ([recovery](runbooks/recovery.md#earlier-releases)).
- **Forward again** it goes on where it was. Reports say that the days without it weren't counted, and don't show them as nought. The earlier release's own reports don't know that.
- **Rehearse it:** `node test/consent-drill.mjs <a built checkout of the release in use>` for going back and forward, and `node test/deployment-drill.mjs <the same>` for replacing it while forms are being sent.
- Visitors begin anew: their browser gets a new record at the next consent call, so a visitor from before counts as new once, and first touch doesn't reach back across it.

**Page addresses, daily limits and gaps (Release C; no migration).** Servers of both releases run side by side, and either may be deployed first. The former default of 100,000 events a day is now 10,000.

- **While both run,** the earlier one stores addresses by its own rules, in lower case. Clean websites with rules only after the rollout ([runbook](runbooks/analytics-paths.md)).
- **Before anything, while analytics is still on:** `pnpm support:analytics-check --workspace <id> --website <id> --expect on`. Use Nithly's own test website: verified, not archived, and with visits counted. It proves that this ID and this message are ones the deployment takes. Without it, a refusal later says nothing.
- **Rolling back needs analytics off first.** The earlier release knows no rule that an owner added, so it would record what they hid. In this order:
  1. Set `VISIT_ANALYTICS=off` and deploy this release with it.
  2. **Check that it is off:** the same command with `--expect off`. It takes six minutes, and must say `"confirmed": true`. [What it does](#checking-that-analytics-is-off).
  3. Roll back. Set the variable again on the earlier release: a host may restore the settings that it had then. Deploy.
  4. Check again, with this release's command on your computer and the production settings: the earlier release doesn't have it. **Until it confirms, page addresses are being recorded.**
- Withdrawals and deletions keep working, and forms aren't affected. Reports show the days as not counted.
- **Forward again:** deploy this release with analytics off, check it, then switch it on. If the earlier release counted visits in between, run the clean-up.
- **Rehearse it:** `node test/addresses-drill.mjs <a built checkout of Release B>`, and `node test/collection-drill.mjs <the same>` for the check, with real servers of both releases.

**Destructive migrations** never run at startup. Apply one by hand, after a backup, once no older version is running ([runbooks/migrations.md](runbooks/migrations.md)).

### Checking that analytics is off

A 404 alone proves little: a wrong address, an ID nobody has and a website without analytics all get one too. `pnpm support:analytics-check` changes no record of a customer, and asks for a website you name:

| It checks                                                                                            | So that                                                           |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| The website exists, is verified, and has visits counted                                              | Nothing but the deployment's own switch can be the reason         |
| The same visit that was taken with `--expect on` gets 404                                            | It isn't refused for how it is written                            |
| The same server, asked at once for the same website, takes a withdrawal (204, for the right address) | It is Nithly that answers, and it knows the website               |
| The tracking script says that it collects nothing                                                    | Browsers stop asking                                              |
| All this again every 5 seconds for 6 minutes, each time on a new connection                          | More than one server is asked                                     |
| No server wrote in that time that it is counting                                                     | Also one that no answer came from: each writes it every 5 minutes |

| `problems`                                                 | Do                                                                                                             |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `visits_not_refused`, `script_collecting`                  | Analytics is on somewhere. Look at `VISIT_ANALYTICS` and deploy again                                          |
| `a_server_still_counts`                                    | An old server still runs, or started in that time. Wait until the host has stopped it, and check again         |
| `website_not_recognised`                                   | Wrong `PUBLIC_ORIGIN` or database, or the server couldn't be reached                                           |
| `visit_not_taken`, `script_not_collecting` (`--expect on`) | This website can't prove anything. Choose another                                                              |
| `check_visit_not_deleted`                                  | The visit it made with `--expect on`, or found taken, is still there, as `/nithly-check`. It expires by itself |

## Health

| Endpoint                           | Means                                                                                                                                                                                                                 |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/health/live`          | The process is running.                                                                                                                                                                                               |
| `GET /api/v1/health/ready`         | The database answers and this instance's migrations are applied. It returns 503 otherwise. Send traffic only to instances that are ready.                                                                             |
| `GET /api/v1/health/jobs`          | Background work is being done ([runbooks/jobs.md](runbooks/jobs.md#watching)). For monitoring, never for routing traffic.                                                                                             |
| `GET /api/v1/health/email`         | Email from businesses is going out ([runbooks/customer-email.md](runbooks/customer-email.md#looking)). For monitoring, never for routing traffic.                                                                     |
| `GET /api/v1/health/account-email` | Sign-in and team email is being accepted. For monitoring, never for routing traffic.                                                                                                                                  |
| `GET /api/v1/health/analytics`     | Visits are being taken in: 503 with `busy`, `refused` or `storage_failing` ([runbooks/analytics-limits.md](runbooks/analytics-limits.md#when-the-health-check-complains)). For monitoring, never for routing traffic. |
| `GET /api/v1/health/recovery`      | 503 in recovery mode, when the safety ledger is away or behind, or when a deletion has waited for minutes ([runbooks/recovery.md](runbooks/recovery.md)). For monitoring, never for routing traffic.                  |
