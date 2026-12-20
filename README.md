# Nithly Server

NestJS with Express and MongoDB for Nithly's marketing platform. The dashboard lives in the separate `nithly-web` repository. Shared validation schemas and response types live in `packages/contracts` and build with the server.

## Local development

Use Node 24+ and pnpm 12.26.0. Copy `.env.example` to `.env`. Set a dedicated MongoDB replica-set URI and OpenID Connect client credentials, then register the callback at the dashboard origin, for example `http://localhost:5173/api/v1/auth/callback`. Forward `/api` requests on that origin to the server.

```powershell
pnpm.cmd install --frozen-lockfile
pnpm.cmd build
pnpm.cmd start
```

`GET /api/v1/health/live` checks the process and `GET /api/v1/health/ready` checks MongoDB. API writes require the configured dashboard `Origin`. Use a trusted HTTPS issuer that supports authorization-code flow with PKCE, signed ID tokens and an `email_verified` claim. Publish the dashboard on one origin with the API behind its reverse proxy. Set `NODE_ENV=production`, an HTTPS `APP_ORIGIN`, and a database principal scoped to `nithly_marketing_prod`. The reverse proxy should enforce per-client request limits and omit cookies and OIDC callback query parameters from its access logs. Use different OIDC clients and credentials for development and production.

The startup configuration accepts `nithly_marketing_dev`, `nithly_marketing_test`, or `nithly_marketing_prod` only in its matching environment. Supply fresh MongoDB namespaces and credentials with no legacy access. Keep environment values out of Git.

The current backend covers OpenID Connect sign-in, Mongo-backed sessions, organization creation and listing, owner/member permissions, and invitation creation, cancellation, acceptance and membership removal. Owners can share invitation links directly. Configuring an email sender and integrating the dashboard are separate from the backend checkout.

## Documentation

Current marketing documents: [architecture](docs/architecture.md), [authorization](docs/authorization.md), the [websites API](docs/api/websites.md) and the [domains runbook](docs/runbooks/domains.md). The dashboard's product documents are in `nithly-web/docs/marketing`. The legacy `nithly-web/docs/PRD.md`, `SAD.md` and `SEC.md` describe the earlier product and are not marketing requirements.

## Integration checks

Set `MONGODB_URI` in a gitignored `.env.test` to a dedicated test replica set, then run `pnpm.cmd build` and `pnpm.cmd test:integration`. The suite writes only to `nithly_marketing_test` and starts a loopback identity provider for the test. CI provisions its own replica set for each run.
