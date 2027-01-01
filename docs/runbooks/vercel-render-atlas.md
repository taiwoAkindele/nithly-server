# Runbook: hosting on Vercel, Render, MongoDB Atlas and Cloudflare

For the owner and operators. This is one way to meet the hosting contract in [../deployment.md](../deployment.md). Variables are described in [../configuration.md](../configuration.md). Provider screens change: where a menu name below differs, look for the setting it names.

## The layout

```
Cloudflare DNS (DNS only)
│
app[.staging].nithly.com ──► Vercel, one project (nithly-web)
                               dashboard files only, with the header policy from vercel.json;
                               built with VITE_API_ORIGIN = https://api[.staging].nithly.com
   the browser calls the API directly (CORS, credentials)
                                         │
api[.staging].nithly.com ───┐ ◄──────────┘
forms[.staging].nithly.com ─┴► Render custom domains ──► Render proxy ──► nithly-server image
                                                                           │ TLS
                                                                           ▼
                                                          MongoDB Atlas, one project per environment
```

| Environment | Dashboard (Vercel)       | API (Render)             | Public forms (Render)      | API service (Render)    | Database                                          |
| ----------- | ------------------------ | ------------------------ | -------------------------- | ----------------------- | ------------------------------------------------- |
| Staging     | `app.staging.nithly.com` | `api.staging.nithly.com` | `forms.staging.nithly.com` | `nithly-server`         | `nithly_marketing_staging` on an Atlas M0 cluster |
| Production  | `app.nithly.com`         | `api.nithly.com`         | `forms.nithly.com`         | `nithly-api-production` | `nithly_marketing` on a dedicated Atlas cluster   |

- **Vercel serves files and forwards nothing.** The dashboard calls the API on its own origin, `VITE_API_ORIGIN`, built into each deployment. `vercel.json` has no API rewrite and names no API, and `/api/*` on the dashboard's host is a 404. `src/test/vercel-config.test.ts` checks this and the header policy.
- **The API answers the dashboard on `API_ORIGIN` only,** with CORS for exactly `APP_ORIGIN`. Any other origin can't read its responses, and every write still needs `Origin: APP_ORIGIN`. The dashboard's own host and the service's `onrender.com` address get a 404 for everything except the health checks.
- **The session cookie belongs to `api.*`.** It's host-only (`__Host-`), `Secure`, `HttpOnly` and `SameSite=Lax`. `app.*` and `api.*` are one site (`nithly.com`), so the browser sends it with the dashboard's requests and with nothing from another site.
- **The forms host is separate.** `forms.*` is a different host name from `api.*`, so the cookie never reaches it, and the forms host drops and never sets cookies.
- **Staging can't reach the production API, nor a preview.** The production API answers only `https://app.nithly.com`, and staging's only `https://app.staging.nithly.com`. A preview deployment (`*.vercel.app`) gets no answer it can read from either, and no cookie: see §5.
- **One route for every browser request.** Both `api.*` and `forms.*` reach the server through Render's own chain of proxies, so one `TRUST_PROXY` fits both ("Client addresses" below).

## 1. Before the first deployment: the proxy test

Nithly counts some limits per client address, which it takes from Render's proxies (`TRUST_PROXY`). What they send can only be seen live. This test takes about 5 minutes, uses one throwaway service and no Nithly code, and decides `TRUST_PROXY`. The kit is in `deploy-header-probe/` in the workspace.

1. **Render.** Choose New → Web Service → Existing image, and enter `traefik/whoami`.
   - Name: `nithly-header-probe`. Region: the one you use for Nithly. Instance type: Free.
   - Environment variable: `WHOAMI_PORT_NUMBER` = `10000`, the port Render expects.
   - When it's live, note its address, for example `https://nithly-header-probe.onrender.com`.
2. **Run the check** from `deploy-header-probe/`: `node check.mjs https://nithly-header-probe.onrender.com`
3. **Read the result:**
   - **All checks passed:** set `TRUST_PROXY` to the value it prints. On 31 December 2026 that was `3`: Cloudflare, which Render uses itself, then Render's proxy, then one inside the container.
   - **Any check failed:** stop, and keep `TRUST_PROXY` as it is. Send the output: it shows your own public IP address and nothing else personal.
4. **Delete the probe** service in Render.
5. **Prove it on the forms host** after the deployment, because the probe has another address than your own domains. Request a form page 260 times within 5 minutes, each with another made-up `X-Forwarded-For`. Some answers must be 429, and at the same time a phone on mobile data must still open a form. Only 404 or 200 means that made-up addresses are believed; a refused phone means that visitors are counted together.

**Repeat steps 1–4 for the production service's instance type and region, and step 5 every few months.** We found no promise from Render that the number of proxies stays the same.

## 2. Cloudflare DNS

In the `nithly.com` zone, add these records, with **Proxy status: DNS only** (grey cloud):

| Type  | Name            | Target                                                                           |
| ----- | --------------- | -------------------------------------------------------------------------------- |
| CNAME | `app.staging`   | the value Vercel shows when you add the domain (normally `cname.vercel-dns.com`) |
| CNAME | `api.staging`   | the staging service's Render address (today `nithly-server.onrender.com`)        |
| CNAME | `forms.staging` | the same as `api.staging`                                                        |
| CNAME | `app`           | as for `app.staging`                                                             |
| CNAME | `api`           | the production service's Render address                                          |
| CNAME | `forms`         | the same as `api`                                                                |

- **Keep the records DNS only.** Proxying adds a hop, which changes what `TRUST_PROXY` must say, and it gets in the way of the providers' own certificates.
- **Each `api` name points at the same Render service as that environment's `forms` name.** Add the production `api` and `forms` records, DNS only, before production goes live: the production dashboard is built to call `https://api.nithly.com`.
- **If the zone has CAA records,** allow both providers' certificate authorities. Both use Let's Encrypt; Vercel and Render list theirs in their custom-domain docs.
- **Leave SSL/TLS settings alone.** They apply only to proxied records.

## 3. MongoDB Atlas, once per environment

1. **Project:** create a separate project for each environment: `Nithly staging` and `Nithly production`.
2. **Cluster:**
   - Staging: M0 (Free).
   - Production: a dedicated tier, with cloud backups on (decision 6 in `Nithly-deployment-decisions.md`).
   - Put the region next to the Render region.
3. **Database user** (Database Access → Add New Database User):
   - Authentication: password. Generate a long one and keep it in your password manager.
   - Privileges: **Specific Privileges** → role `readWrite` → database **exactly** the environment's `MONGODB_DATABASE`: `nithly_marketing_staging` for staging, `nithly_marketing` for production. Don't give it Atlas admin, `readWriteAnyDatabase` or any other database.
   - `readWrite` includes creating and removing indexes, which the startup migrations need.
4. **Network access:** in Render, open the service → Connect → Outbound and copy its outbound IP ranges. Add each one in Atlas under Network Access. Don't add `0.0.0.0/0`.
5. **Connection string:** Connect → Drivers gives `mongodb+srv://<user>:<password>@<cluster>.<id>.mongodb.net/?retryWrites=true&w=majority&appName=<name>`.
   - Put the password in it. URL-encode `@ : / ? # [ ] %` if the password contains them.
   - Leave the database out of the path: `MONGODB_DATABASE` chooses it.

**The database name must match the user's privileges.** The server compares them at startup:

- **A user that can do more** (other databases, or user or cluster administration) produces the warning `database_privileges_broad`.
- **A user without `readWrite` on `MONGODB_DATABASE`** fails its first migration write. The instance stops before it listens, so the deploy fails its health check and the previous version keeps serving.

After the first deploy, search the Render logs for `database_privileges`: there should be no match.

## 4. Render, once per environment

New → Web Service → connect the `nithly-server` repository.

| Setting            | Staging                                                      | Production                              |
| ------------------ | ------------------------------------------------------------ | --------------------------------------- |
| Name               | `nithly-server` (as created)                                 | `nithly-api-production`                 |
| Language / runtime | Docker (it builds the Dockerfile's last stage, `production`) | the same                                |
| Branch             | the one you release to staging                               | the one you release to production       |
| Region             | the one you chose, the same as Atlas                         | the same                                |
| Instance type      | Free                                                         | a paid instance that doesn't sleep      |
| Health check path  | `/api/v1/health/ready`                                       | the same                                |
| Custom domains     | `forms.staging.nithly.com` and `api.staging.nithly.com`      | `forms.nithly.com` and `api.nithly.com` |

- **Keep the three origins in step.** `API_ORIGIN` here and Vercel's `VITE_API_ORIGIN` for the same environment must be the same value; `APP_ORIGIN` is that environment's dashboard. If an address changes, change all three.
- **Add no other custom domain.** The `api` and `forms` names both reach the same service. Only `api.*` sets the session cookie, and the forms host never receives it.

**Environment variables.** Generate each secret fresh for each environment, and never copy one between environments: `node -e "console.log(crypto.randomBytes(32).toString('hex'))"`.

| Variable                                              | Staging                                                                            | Production                 | Why                                                                                                                                         |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                            | `production`                                                                       | `production`               | Nithly never reads it. The image no longer sets it, so it comes from here, for the libraries that read it.                                  |
| `HOST`                                                | `0.0.0.0`                                                                          | `0.0.0.0`                  | Listen inside the container.                                                                                                                |
| `PORT`                                                | leave unset                                                                        | leave unset                | Render sets it (10000), and the server reads it.                                                                                            |
| `APP_ORIGIN`                                          | `https://app.staging.nithly.com`                                                   | `https://app.nithly.com`   | The one origin CORS and the `Origin` check allow; email links and redirects after sign-in.                                                  |
| `API_ORIGIN`                                          | `https://api.staging.nithly.com`                                                   | `https://api.nithly.com`   | Where the dashboard calls the API: dashboard routing, cookie flags. The same as Vercel's `VITE_API_ORIGIN`.                                 |
| `PUBLIC_ORIGIN`                                       | `https://forms.staging.nithly.com`                                                 | `https://forms.nithly.com` | Turns on the public host.                                                                                                                   |
| `FORMS_SECRET`                                        | new 64 hex                                                                         | new 64 hex                 | Signs form attempt tokens.                                                                                                                  |
| `TRUST_PROXY`                                         | `3`, as the proxy test found                                                       | what the test finds there  | Believes exactly Render's own proxies. Never `true`, or a range that covers everyone.                                                       |
| `MONGODB_URI`                                         | the staging connection string                                                      | the production one         |                                                                                                                                             |
| `MONGODB_DATABASE`                                    | `nithly_marketing_staging`                                                         | `nithly_marketing`         | Must be the database in the user's `readWrite` privilege.                                                                                   |
| `JOB_RUNNER`                                          | `on`                                                                               | `on`                       | One service, so it runs the jobs too.                                                                                                       |
| `NOTIFICATION_EMAIL`                                  | `off`, then `on` once the email flows are checked by hand                          | `on` once checked          |                                                                                                                                             |
| `AUTH_MAIL_TRANSPORT`                                 | `resend`                                                                           | `resend`                   | Mailpit only works on a developer's machine.                                                                                                |
| `AUTH_EMAIL_FROM`                                     | for example `Nithly <no-reply@mail.nithly.com>`                                    | the same domain            | It must be a domain verified in Resend.                                                                                                     |
| `RESEND_API_KEY`                                      | the staging key                                                                    | the production key         |                                                                                                                                             |
| `AUTH_CODE_SECRET`                                    | new 64 hex                                                                         | new 64 hex                 | Protects registration and reset links.                                                                                                      |
| `LEDGER_MONGODB_URI`, `LEDGER_MONGODB_DATABASE`       | the staging ledger (below)                                                         | the production ledger      | Required. The server doesn't start without them.                                                                                            |
| `LEDGER_SECRET`                                       | new 64 hex                                                                         | new 64 hex                 | Required. Keep a copy in your password manager.                                                                                             |
| `LEDGER_OPT_OUTS`                                     | `off`                                                                              | `off`                      | Required. `off` until counsel confirms the digests (owner, 31 December 2026; [../legal-responsibilities.md](../legal-responsibilities.md)). |
| `VISIT_ANALYTICS`                                     | `on`, to validate Release B                                                        | leave unset (`off`)        | Off for customers until Releases B and C are validated (owner, 1 January 2027).                                                             |
| `ANALYTICS`                                           | `off`                                                                              | `off`                      | The server no longer reads it. An earlier release does after a rollback, and must collect nothing.                                          |
| `BACKUP_MAX_AGE_DAYS`                                 | `35`                                                                               | `35`                       | Required. Must be true of the cluster's backup policy ([recovery.md](recovery.md#which-backups-may-be-used)).                               |
| `LEDGER_RETENTION_DAYS`                               | `90`                                                                               | `90`                       | The default. Written out so that both periods can be read side by side.                                                                     |
| `CUSTOMER_EMAIL_TRANSPORT` and the other `CUSTOMER_*` | leave unset until [customer-email.md](customer-email.md#turning-it-on) is followed | leave unset until then     | Emails from businesses to respondents. Without them workflows only tag contacts.                                                            |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | omit unless you have an identity provider                                          | the same                   | Its redirect URI is `<API_ORIGIN>/api/v1/auth/callback`.                                                                                    |

Leave every other variable at its default.

**On the free instance (staging only):**

- It sleeps after 15 idle minutes and takes about a minute to wake, so the first dashboard call or form view after a pause is slow.
- Notification jobs wait in the database until the service wakes.
- An uptime check on `/api/v1/health/live` every 10 minutes keeps it awake. A server that slept is not taken for a restored backup.

**For both environments:**

- **Backups** (production, still to do; staging's free cluster has none). Before the first customer: check that managed backups run, set the 35-day policy below, prove it with `pnpm support:backup-check`, and do a whole recovery drill against a separate restore target ([recovery.md](recovery.md)). Put off until production exists (owner, 1 January 2027).
- **Backup policy** (production): in the cluster's Backup Policy, remove the monthly and yearly items and keep hourly, daily and weekly, none longer than 35 days. Atlas asks whether existing snapshots should follow: that deletes them for good, so look at them first.
- **The safety ledger** ([recovery.md](recovery.md#the-ledger)) goes in a second Atlas project, because a project has one free cluster. Give it its own database user with `readWrite` on that one database, and set `LEDGER_MONGODB_URI` and `LEDGER_MONGODB_DATABASE` on the server. The free cluster is enough: it takes a few small writes every 10 seconds, which also keep Atlas from pausing it after 30 days without connections.

## 5. Vercel, one project

Add New → Project → import the `nithly-web` repository. `vercel.json` sets the framework (Vite), the build command (`pnpm build`) and the output folder (`dist`).

1. **Node.js version:** Settings → Build and Deployment → Node.js Version: 24.x.
2. **pnpm:** if the install step reports a pnpm version mismatch (the repository pins `pnpm@12.26.0`), add the build environment variable `ENABLE_EXPERIMENTAL_COREPACK` = `1`. It's a Vercel build setting, not an application variable.
3. **Domains** (Settings → Domains):
   - `app.nithly.com` → Production, which builds the production branch.
   - `app.staging.nithly.com` → Preview, assigned to the Git branch you release to staging.
4. **Deployment Protection:** Vercel's standard protection asks for a Vercel sign-in on every domain except production custom domains. That includes `app.staging.nithly.com`, which would answer `pnpm headers:check` and the deployed tests with a Vercel login page.
   - **Recommended: turn Vercel Authentication off.** The dashboard needs a Nithly sign-in anyway, and preview deployments can't use any API.
   - Or keep it on and accept that staging checks run in a signed-in browser only.
5. **Environment variable `VITE_API_ORIGIN`** (Settings → Environment Variables). It's built into the bundle, so a change takes effect at the next deployment. It is not a secret.

   | Environment | Value                            | Branches                                  |
   | ----------- | -------------------------------- | ----------------------------------------- |
   | Production  | `https://api.nithly.com`         | the production branch                     |
   | Preview     | `https://api.staging.nithly.com` | all preview branches, including staging's |

   Never give Preview the production value. Four things keep a preview away from the production API:
   - **Vercel's scoping:** previews build with Preview's value only.
   - **The build refuses it:** a preview build whose `VITE_API_ORIGIN` is the production dashboard's sibling (`api.nithly.com` beside `app.nithly.com`, from Vercel's `VERCEL_PROJECT_PRODUCTION_URL`) stops with an error.
   - **The production API refuses it:** CORS answers only `https://app.nithly.com`, so a page on `*.vercel.app` can't read anything, and writes need that exact `Origin`.
   - **No cookie:** `*.vercel.app` is another site, so the `SameSite=Lax` session cookie is never sent from it.

   A missing or invalid value fails the build with a message naming `VITE_API_ORIGIN`.

6. **Plan:** the Hobby plan is for non-commercial personal use only. Production needs Pro.

## 6. Checks after each deployment

Run these from a terminal against the environment you just deployed (staging shown):

| Check                                                                                                                                                     | Expected                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `curl -s https://api.staging.nithly.com/api/v1/health/ready`                                                                                              | `{"ok":true}`                                                                                              |
| `curl -s -o /dev/null -w "%{http_code}" https://api.staging.nithly.com/api/v1/session`                                                                    | `401`. The API's host is the dashboard's API.                                                              |
| `curl -s -D - -o /dev/null -H "Origin: https://app.staging.nithly.com" https://api.staging.nithly.com/api/v1/session \| grep -i access-control`           | `access-control-allow-origin: https://app.staging.nithly.com` and `access-control-allow-credentials: true` |
| `curl -s -D - -o /dev/null -H "Origin: https://evil.example" https://api.staging.nithly.com/api/v1/session \| grep -i access-control`                     | no output. No other origin may read the API.                                                               |
| `curl -s -o /dev/null -w "%{http_code}" -X POST -H "Origin: https://evil.example" https://api.staging.nithly.com/api/v1/session/logout`                   | `403`. Writes need the dashboard's `Origin`.                                                               |
| `curl -s -o /dev/null -w "%{http_code}" https://app.staging.nithly.com/api/v1/session`                                                                    | `404`. The dashboard's host forwards nothing.                                                              |
| `curl -s -o /dev/null -w "%{http_code}" https://forms.staging.nithly.com/api/v1/public/status`                                                            | `200`                                                                                                      |
| `curl -s -o /dev/null -w "%{http_code}" https://forms.staging.nithly.com/api/v1/session`                                                                  | `404`. Dashboard routes are refused on the forms host.                                                     |
| `curl -s -D - -o /dev/null -H "Origin: https://app.staging.nithly.com" https://forms.staging.nithly.com/api/v1/public/status \| grep -i "access-control\\ | set-cookie"`                                                                                               | no output |
| `pnpm headers:check https://app.staging.nithly.com https://api.staging.nithly.com` in `nithly-web`                                                        | "sends the header policy on pages and assets, and connects only to https://api.staging.nithly.com"         |
| Sign in, create a workspace and website, publish a form, submit it on the forms host, export the responses                                                | Everything works. In the browser's storage, `__Host-nithly_session` is on `api.staging.nithly.com` only.   |
| The deployed browser suite ([nithly-web/docs/deployed-testing.md](../../../nithly-web/docs/deployed-testing.md)), with `E2E_API_ORIGIN`                   | Passes                                                                                                     |

## Client addresses

Nithly limits some actions per client address:

- password sign-in: 40 per 5 minutes per address, as well as 10 per account;
- the start of sign-in;
- registration and password reset;
- invitation answers;
- hosted form views and submissions.

The browser reaches both `api.*` and `forms.*` through Render's three proxies: Cloudflare (Render's own use of it, not your zone), Render's proxy, and one inside the container. With `TRUST_PROXY=3` the server counts each visitor's own address on both, and ignores a made-up `X-Forwarded-For`.

The earlier limitation, where dashboard limits counted Vercel's servers instead of visitors, came from Vercel forwarding `/api`. Calling the API directly removes it, so the `PROXY_SECRET` proposal is no longer needed.

- **Why a count and not ranges.** `uniquelocal` stops at the proxy inside the container (`::1`), and every visitor would share one allowance. Naming Cloudflare's ranges would also believe people who come from Cloudflare's own network, such as users of its VPN, and they could make up an address.
- **The count must be exact.** Too low, and visitors share an allowance. Too high, and a visitor can choose their own address. If anything is ever added in front of only one of the two hosts, no count fits both: stop and test again.
- **Keep the Cloudflare records DNS only.** Proxying them adds a hop that `TRUST_PROXY` doesn't name. The count would then be too low, and the server would count a proxy's address.

## Rolling back

- **Server:** in Render, open the service → Events → choose an earlier deploy → Rollback. A previous version ignores migrations newer than itself ([../deployment.md](../deployment.md#releasing-a-version)). **Not past the release with migration `0017`:** earlier ones answer 503 on that database. Render may also bring back the variables the earlier deploy had: **never rely on that for `VISIT_ANALYTICS`.** Going back to the release before page rules, first switch it off and check that it is with `support:analytics-check`, before and after ([../deployment.md](../deployment.md#checking-that-analytics-is-off)).
- **Dashboard:** in Vercel, open Deployments → the previous production deployment → Promote.
- **Dashboard and API together:** a dashboard built for the direct API needs a server that has `API_ORIGIN`. Roll the server back only as far as a version that has it, or roll both back together.
- **DNS:** pointing `app.*`, `api.*` or `forms.*` elsewhere takes effect within the record's TTL.
