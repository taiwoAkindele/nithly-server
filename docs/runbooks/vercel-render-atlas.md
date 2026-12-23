# Runbook: hosting on Vercel, Render, MongoDB Atlas and Cloudflare

For the owner and operators. This is one way to meet the hosting contract in [../deployment.md](../deployment.md). Variables are described in [../configuration.md](../configuration.md). Provider screens change: where a menu name below differs, look for the setting it names.

## The layout

```
Cloudflare DNS (DNS only)
│
app[.staging].nithly.com ──► Vercel, one project (nithly-web)
   │  dashboard files, with the header policy from vercel.json
   └─ /api/* ── rewrite ──► https://api[.staging].nithly.com/api/*
                              (Vercel sends X-Forwarded-Host: app[.staging].nithly.com)
                                         │
api[.staging].nithly.com ───┐
forms[.staging].nithly.com ─┴► Render custom domains ──► Render proxy ──► nithly-server image
                                                                           │ TLS
                                                                           ▼
                                                          MongoDB Atlas, one project per environment
```

| Environment | Dashboard (Vercel)       | Public forms (Render)      | API host (Render)        | API service (Render)    | Database                                          |
| ----------- | ------------------------ | -------------------------- | ------------------------ | ----------------------- | ------------------------------------------------- |
| Staging     | `app.staging.nithly.com` | `forms.staging.nithly.com` | `api.staging.nithly.com` | `nithly-server`         | `nithly_marketing_staging` on an Atlas M0 cluster |
| Production  | `app.nithly.com`         | `forms.nithly.com`         | `api.nithly.com`         | `nithly-api-production` | `nithly_marketing` on a dedicated Atlas cluster   |

- **The API host is only Vercel's forwarding target.** The browser only ever talks to the dashboard host, and Vercel forwards `/api` to `api.staging.nithly.com`. The API answers only for `APP_ORIGIN` and `PUBLIC_ORIGIN`, so any other name gets a 404 for everything except the health checks. That covers `api.staging.nithly.com` reached directly, and the service's `onrender.com` address.
  - The server recognises a forwarded request by the `X-Forwarded-Host` that Vercel sets, not by the name it was sent to.
  - `api.*` is a different host from `app.*`, so the dashboard's host-only `__Host-` cookie is never sent there.
- **The forms host never passes through Vercel.** It points straight at the Render service, so dashboard cookies, which belong to `app.*` only, can never reach it.
- **Vercel's `vercel.json` holds both environments.** Each `/api` rewrite applies only on its own dashboard host, so staging can't reach the production API, and preview deployments (`*.vercel.app`) reach no API at all. `src/test/vercel-config.test.ts` checks this and the header policy.

## 1. Before the first deployment: the header test

Nithly recognises the dashboard by the `X-Forwarded-Host` that Vercel sends, and by the private address of Render's proxy (`TRUST_PROXY`). Vercel documents the headers it sends. What Render's proxy does with them can only be seen live. This test takes about 10 minutes, uses two throwaway services and no Nithly code, and decides `TRUST_PROXY`. The kit is in `deploy-header-probe/` in the workspace.

1. **Render.** Choose New → Web Service → Existing image, and enter `traefik/whoami`.
   - Name: `nithly-header-probe`. Region: the one you will use for Nithly. Instance type: Free.
   - Environment variable: `WHOAMI_PORT_NUMBER` = `10000`, the port Render expects.
   - When it's live, note its address, for example `https://nithly-header-probe.onrender.com`.
2. **Vercel.** In `deploy-header-probe/vercel.json`, replace `REPLACE-WITH-PROBE` with the probe's Render name. Then, from that folder, run `pnpm dlx vercel@latest deploy --prod` and sign in when asked. Note the `https://….vercel.app` address it prints.
3. **Run the check:** `node check.mjs https://<probe>.vercel.app https://nithly-header-probe.onrender.com`
4. **Read the result:**
   - **All checks passed:** use the `TRUST_PROXY` value it prints, and go on to step 2 of this runbook.
   - **Any check failed:** stop, and don't deploy Nithly on this layout. Send the output: it shows your own public IP address and nothing else personal.
5. **Delete the probe.** Delete the Render service, and delete the Vercel project (Settings → Advanced → Delete Project).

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
- **Each `api` name points at the same Render service as that environment's `forms` name.** Add a CNAME for `api` (production) to the production service's Render address, DNS only, before production goes live: the production rewrite in `nithly-web/vercel.json` already goes to `https://api.nithly.com/api/:path*`.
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

- **Keep the rewrites in step with the domains.** Staging's rewrite in `nithly-web/vercel.json` goes to `api.staging.nithly.com`. Production's goes to `api.nithly.com`. If an address changes, change that environment's rewrite `destination` to match.
- **Add no other custom domain.** The `api` and `forms` names both reach the same service, and neither sets or receives the dashboard's cookie.

**Environment variables.** Generate each secret fresh for each environment, and never copy one between environments: `node -e "console.log(crypto.randomBytes(32).toString('hex'))"`.

| Variable                                               | Staging                                                   | Production                                | Why                                                                                                        |
| ------------------------------------------------------ | --------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                             | `production`                                              | `production`                              | Nithly never reads it. The image no longer sets it, so it comes from here, for the libraries that read it. |
| `HOST`                                                 | `0.0.0.0`                                                 | `0.0.0.0`                                 | Listen inside the container.                                                                               |
| `PORT`                                                 | leave unset                                               | leave unset                               | Render sets it (10000), and the server reads it.                                                           |
| `APP_ORIGIN`                                           | `https://app.staging.nithly.com`                          | `https://app.nithly.com`                  | Host routing, the `Origin` check, cookie flags, email links.                                               |
| `PUBLIC_ORIGIN`                                        | `https://forms.staging.nithly.com`                        | `https://forms.nithly.com`                | Turns on the public host.                                                                                  |
| `FORMS_SECRET`                                         | new 64 hex                                                | new 64 hex                                | Signs form attempt tokens.                                                                                 |
| `TRUST_PROXY`                                          | the value the header test printed, normally `uniquelocal` | the same                                  | Believes Render's private proxy only. **Never a hop count here** (see "Client addresses" below).           |
| `MONGODB_URI`                                          | the staging connection string                             | the production one                        |                                                                                                            |
| `MONGODB_DATABASE`                                     | `nithly_marketing_staging`                                | `nithly_marketing`                        | Must be the database in the user's `readWrite` privilege.                                                  |
| `JOB_RUNNER`                                           | `on`                                                      | `on`                                      | One service, so it runs the jobs too.                                                                      |
| `NOTIFICATION_EMAIL`                                   | `off`, then `on` once the email flows are checked by hand | `on` once checked                         |                                                                                                            |
| `AUTH_MAIL_TRANSPORT`                                  | `resend`                                                  | `resend`                                  | Mailpit only works on a developer's machine.                                                               |
| `AUTH_EMAIL_FROM`                                      | for example `Nithly <no-reply@mail.nithly.com>`           | the same domain                           | It must be a domain verified in Resend.                                                                    |
| `RESEND_API_KEY`                                       | the staging key                                           | the production key                        |                                                                                                            |
| `AUTH_CODE_SECRET`                                     | new 64 hex                                                | new 64 hex                                | Protects registration and reset links.                                                                     |
| `TERMS_VERSION`, `TERMS_URL`, `DPA_VERSION`, `DPA_URL` | optional synthetic values for testing collection          | only once the documents are legally ready | All four or none ([collection.md](collection.md)).                                                         |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`  | omit unless you have an identity provider                 | the same                                  | Its redirect URI is `<APP_ORIGIN>/api/v1/auth/callback`.                                                   |

Leave every other variable at its default.

**On the free instance (staging only):**

- It sleeps after 15 idle minutes and takes about a minute to wake, so the first dashboard call or form view after a pause is slow.
- Notification jobs wait in the database until the service wakes.
- An uptime check on `/api/v1/health/live` every 10 minutes keeps it awake.

## 5. Vercel, one project

Add New → Project → import the `nithly-web` repository. `vercel.json` sets the framework (Vite), the build command (`pnpm build`) and the output folder (`dist`).

1. **Node.js version:** Settings → Build and Deployment → Node.js Version: 24.x.
2. **pnpm:** if the install step reports a pnpm version mismatch (the repository pins `pnpm@12.26.0`), add the build environment variable `ENABLE_EXPERIMENTAL_COREPACK` = `1`. It's a Vercel build setting, not an application variable.
3. **Domains** (Settings → Domains):
   - `app.nithly.com` → Production, which builds the production branch.
   - `app.staging.nithly.com` → Preview, assigned to the Git branch you release to staging.
4. **Deployment Protection:** Vercel's standard protection asks for a Vercel sign-in on every domain except production custom domains. That includes `app.staging.nithly.com`, which would answer `pnpm headers:check` and the deployed tests with a Vercel login page.
   - **Recommended: turn Vercel Authentication off.** The dashboard needs a Nithly sign-in anyway, and preview deployments can't reach any API.
   - Or keep it on and accept that staging checks run in a signed-in browser only.
5. **Add no environment variables for the app.** The bundle calls the relative path `/api`. `API_PROXY_TARGET` is for the local development server only.
6. **Plan:** the Hobby plan is for non-commercial personal use only. Production needs Pro.

## 6. Checks after each deployment

Run these from a terminal against the environment you just deployed (staging shown):

| Check                                                                                                                                | Expected                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `curl -s -o /dev/null -w "%{http_code}" https://app.staging.nithly.com/api/v1/session`                                               | `401`. The dashboard host is recognised through Vercel. **A `404` means the forwarded host didn't arrive: stop.** |
| `curl -s https://app.staging.nithly.com/api/v1/health/ready`                                                                         | `{"ok":true}`                                                                                                     |
| `curl -s -o /dev/null -w "%{http_code}" https://forms.staging.nithly.com/api/v1/public/status`                                       | `200`                                                                                                             |
| `curl -s -o /dev/null -w "%{http_code}" https://forms.staging.nithly.com/api/v1/session`                                             | `404`. Dashboard routes are refused on the forms host.                                                            |
| `curl -s -o /dev/null -w "%{http_code}" https://api.staging.nithly.com/api/v1/session`                                               | `404`. The API host reached directly grants nothing.                                                              |
| `curl -s -o /dev/null -w "%{http_code}" -H "X-Forwarded-Host: app.staging.nithly.com" https://api.staging.nithly.com/api/v1/session` | `404`. A visitor's own forwarded host isn't believed.                                                             |
| `curl -sI https://forms.staging.nithly.com/api/v1/public/status \| grep -i set-cookie`                                               | no output                                                                                                         |
| `pnpm headers:check https://app.staging.nithly.com` in `nithly-web`                                                                  | "sends the header policy on pages and assets"                                                                     |
| `curl -sI https://app.staging.nithly.com/api/v1/session`                                                                             | The API's own headers. Vercel may add its `strict-transport-security`, but should add nothing else.               |
| Sign in, create a workspace and website, publish a form, submit it on the forms host, export the responses                           | Everything works, and the sign-in cookie is `__Host-nithly_session` on `app.staging.nithly.com`                   |
| The deployed browser suite ([nithly-web/docs/deployed-testing.md](../../../nithly-web/docs/deployed-testing.md))                     | Passes                                                                                                            |

## Client addresses, and what to resolve before production

**The limitation.** Nithly limits some dashboard actions per client address:

- password sign-in: 40 per 5 minutes per address, as well as 10 per account;
- the start of sign-in;
- registration and password reset;
- invitation answers.

On this layout, dashboard requests reach the API through two proxies (Vercel, then Render), but form requests through one (Render). `TRUST_PROXY` can believe Render's private proxy, but not Vercel, whose addresses are neither fixed nor published. So:

- **On the forms host,** the address counted is the visitor's real one, and a made-up `X-Forwarded-For` is ignored.
- **On the dashboard,** the address counted is the Vercel server that forwarded the request. Users whose requests pass through the same Vercel server share one allowance. Someone making many failed sign-ins can cause "Too many attempts" errors for other users on that server for up to 5 minutes. Guessing passwords is still limited per account, so this affects availability, not account safety.
- **A hop count isn't a fix.** `TRUST_PROXY=2` would count the right address on the dashboard, but on the forms host it would believe whatever address a visitor makes up, so form rate limits could be dodged.

For staging, this is acceptable as it is.

**Proposed resolution before production** (not built: it needs approval, because it changes server code and adds one variable):

1. **Vercel proves each forwarded request is its own.** Vercel's documented method is a request-header transform that sets a secret header, `x-nithly-proxy`, on every `/api` rewrite. Its value comes from a Vercel environment variable, so the secret is never in the repository. Vercel's `set` replaces any value a visitor sends.
2. **The server takes one new secret variable,** for example `PROXY_SECRET` (64 hex characters, with room for a second value while rotating). When it's set, a dashboard-host request is believed only if the header matches, compared in constant time. Only then does the server take the client address from Vercel's `x-real-ip`. Without a match, dashboard routes return 404. That also closes any direct route (`api.*`, `forms.*` or `onrender.com`) to the dashboard surface. The forms host is unchanged.
3. **Tests:** integration tests for a matching, missing and wrong secret, the address used in each case, rotation, and the forms host ignoring the header.
4. **What still has to be checked on Vercel first:** whether `routes` with transforms can sit beside `rewrites` and `headers` in one `vercel.json`. Vercel has refused that combination in the past. If it still does, the whole file moves to the `routes` form, with the same behaviour and tests.

The other options are to accept the limitation for the pilot, or to buy Vercel's Enterprise trusted-proxy feature.

## Rolling back

- **Server:** in Render, open the service → Events → choose an earlier deploy → Rollback. A previous version ignores migrations newer than itself ([../deployment.md](../deployment.md#releasing-a-version)).
- **Dashboard:** in Vercel, open Deployments → the previous production deployment → Promote.
- **DNS:** pointing `app.*` or `forms.*` elsewhere takes effect within the record's TTL.
