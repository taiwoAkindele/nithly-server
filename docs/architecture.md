# Architecture (marketing API)

The Nithly marketing API is a NestJS application on Express with one MongoDB replica set. It is a modular monolith: each module owns its collections through its repository, and the others reach them only through what that module exports.

This document describes what is built. Planned work is marked as such.

## Layout

Code is organised by feature. Each feature folder holds its Nest module and splits by role:

- `*.controller.ts`: HTTP only. Validates input with the shared contract schemas (`Validate`) and reads the signed-in user from `@CurrentUser()`, after `SessionGuard` has checked the session. Permission checks stay in services, because they lock inside transactions.
- `*.service.ts`: the business rules and transactions.
- `*.repository.ts`: owns its collections, their document types and **their indexes**, declared on startup. No other module declares an index on them; other modules read them through the owning module's exported repository.
- `*.module.ts`: wiring. Modules import the modules whose repositories or services they use; the graph has no cycles.

| Folder                       | Holds                                                                                                                                                               |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/main.ts`, `src/app.ts`  | Startup, the root module, health checks, middleware order                                                                                                           |
| `src/config/`                | The validated environment                                                                                                                                           |
| `src/database/`              | The MongoDB client, `collection()`, `transaction()` and duplicate-key helpers; nothing about documents                                                              |
| `src/common/`                | HTTP errors and validation (`http.ts`), rate limits and their counters                                                                                              |
| `src/core/`                  | Users, workspaces and memberships: shared by access checks, the production gate and most features (a global module)                                                 |
| `src/platform/`              | `access/` (the single permission check, see [authorization.md](authorization.md)), `audit/`, `jobs/` (queue, runner and their collections), `mail/`, `public-host/` |
| `src/modules/auth/`          | Sessions, sign-in (OpenID Connect and password), reset and registration links, `SessionGuard`                                                                       |
| `src/modules/account/`       | Profile, password change, the last-opened workspace                                                                                                                 |
| `src/modules/organizations/` | Workspaces, members, invitations, the team directory, workspace limits                                                                                              |
| `src/modules/websites/`      | Websites, domains, verification, environments, DNS lookups, support domain recovery                                                                                 |
| `src/modules/form-catalog/`  | Forms and published versions as stored data, shared by the modules below                                                                                            |
| `src/modules/forms/`         | Form editing, publishing, lifecycle and test responses                                                                                                              |
| `src/modules/submissions/`   | Intake, answer checks, attempt tokens, spam signals; responses, receipts, history, conversions and consent records                                                  |
| `src/modules/hosted-forms/`  | The public form page, its assets, the embed script and JSON intake                                                                                                  |
| `src/modules/notifications/` | Team emails, their deliveries, spam review                                                                                                                          |
| `src/modules/responses/`     | The responses list, detail, search, CSV export and download codes                                                                                                   |
| `src/modules/personal-data/` | Finding, copying, correcting, restricting and deleting a person's data                                                                                              |
| `src/modules/privacy/`       | Workspace privacy settings, agreements, collection eligibility and support holds                                                                                    |
| `src/modules/retention/`     | The hourly sweep that erases expired responses                                                                                                                      |
| `src/scripts/`               | Support scripts: `approve-collection.ts` (reviews and suspensions), `agreement-rejections.ts`, `migrate-collection.ts`, `recover-domain.ts`, `clean-deliveries.ts`  |

Shared request and response schemas live in `packages/contracts` and build before the server. `nithly-web` keeps a copy in `src/marketing/contracts.ts`; its test `contracts.parity.test.ts` fails when the two differ.

## Collections

| Collection                | Holds                                                                       | Key indexes                                                                                                                                                                                              |
| ------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `organizations`           | Workspaces, with optional `seatLimit` and `websiteLimit` overrides          | `{ createdBy, operationId }` unique                                                                                                                                                                      |
| `memberships`             | One role per person per workspace                                           | `{ orgId, userId }` unique                                                                                                                                                                               |
| `audit_events`            | Who changed what, without personal data in details                          | `{ orgId, occurredAt, _id }`; TTL on `purgeAt`                                                                                                                                                           |
| `websites`                | Name, status (`active`/`archived`), revision, creator                       | `website_operation` `{ orgId, createdBy, operationId }` unique                                                                                                                                           |
| `website_domains`         | Host names attached to websites, live and released                          | `verified_hostname` `{ hostname }` unique where `verified`; `live_hostname_per_workspace` `{ orgId, hostname }` unique where live; `live_primary_per_website` `{ websiteId, primary }` unique where live |
| `domain_verifications`    | DNS challenges                                                              | `active_challenge_per_domain` `{ domainId }` unique where `active`                                                                                                                                       |
| `website_environments`    | A production and a development identifier per website                       | `{ websiteId, environment }` unique                                                                                                                                                                      |
| `jobs`, `job_attempts`    | Queued work with references only, and each attempt's outcome                | `{ key }` unique; TTL on `purgeAt` (90 days after a job finishes)                                                                                                                                        |
| `forms`                   | Name, status, the working draft and its revision, recipients                | `{ publicId }` unique; `{ orgId, createdBy, operationId }` unique                                                                                                                                        |
| `form_versions`           | Published definitions, never changed after publishing                       | `{ formId, version }` unique                                                                                                                                                                             |
| `submissions`             | Responses: answers by field ID, the version answered, status, `retainUntil` | `{ orgId, formId, environment, status, receivedAt }`; `{ orgId, email }` where present; `{ retainUntil }`                                                                                                |
| `submission_receipts`     | Replay receipts for one attempt (digests only)                              | TTL on `expiresAt` (7 days); `{ submissionId }`                                                                                                                                                          |
| `submission_events`       | What happened to a response, without its answers                            | `{ orgId, submissionId, at }`                                                                                                                                                                            |
| `conversions`             | One per accepted production response; counted or voided                     | `{ submissionId }` unique; `{ orgId, websiteId, status, occurredAt }`                                                                                                                                    |
| `consent_records`         | Marketing consent evidence and its withdrawal history                       | `{ submissionId }` unique; `{ orgId, email }` where present                                                                                                                                              |
| `notification_deliveries` | One per recipient per response, with status and a reason code               | `{ orgId, formId, createdAt }`; `{ submissionId }`                                                                                                                                                       |
| `privacy_settings`        | A workspace's privacy details and confirmed retention                       | `{ orgId }` unique                                                                                                                                                                                       |
| `export_tickets`          | Single-use download codes, stored as digests                                | TTL on `expiresAt` (60 seconds)                                                                                                                                                                          |

Released domains stay as history. Nothing in the websites module deletes data; there is no website deletion in this release. Responses are the data that is deleted: on request (see `docs/runbooks/personal-data-requests.md`) and when their retention runs out (see `docs/runbooks/retention.md`). Conversions are never deleted; a deleted response leaves its conversion counted with `responseDeletedAt` and nothing personal.

## Transactions and concurrency

- Every write that must be all-or-nothing runs in `Database.transaction()`, which uses `withTransaction`: snapshot reads, majority writes, automatic retries of transient errors and write conflicts. A transaction body must therefore be safe to run more than once, and must not call anything outside MongoDB. DNS lookups and email happen outside transactions.
- **Permission lock.** Inside a write transaction, `AccessService.require(..., { lock: true })` raises the caller's `memberships.accessRevision`. A role change or removal committed at the same moment conflicts, and the retry sees the new role.
- **Website lock.** Every website change raises `websites.revision` under its own conditions (for example `status: 'active'`). Changes to one website therefore serialize, and the browser sends the revision it saw so a stale page gets `stale_website`.
- **Limit lock.** Adding or restoring a website raises `organizations.websiteRevision`, so concurrent adds, restores and an operator's change to `websiteLimit` serialize. The count of active websites is read inside the same transaction.
- **Form lock.** Every form change raises `forms.revision` (renames, status, recipients) or `draftRevision` (draft edits); the browser sends the one it saw, so a stale page gets `stale_form`. Publishing copies exactly the draft at the revision the person previewed into a new immutable version.
- **Intake lock.** A production response writes the form, the website, its verified domain, the workspace and its privacy settings (`intakeSequence`) inside its transaction. A close, archive, domain release, support hold or removed privacy link committed at the same moment conflicts, and the retry refuses the response.
- **Review and change locks.** Spam review, correction, restriction and deletion of one response write that response (`reviewSequence`), so two actions on it serialize. Privacy saves send the settings revision and get `stale_privacy` when someone saved first.
- **Jobs commit with their cause.** A job is enqueued inside the transaction that makes it necessary, keyed uniquely (for example `submission.notify:<submissionId>`), so it exists exactly when the change committed. Runners claim jobs with a lease; a lost lease cannot overwrite the new holder's result. Delivery is at least once; email uses the provider's idempotency key.
- **Duplicate keys.** Unique indexes are named, and `duplicateOn(error, indexName)` maps a duplicate-key error to its meaning: a replayed create, a host already used in the workspace (`website_exists`), or a host verified by another workspace (`claimed_elsewhere`).

## Identifiers are not credentials

Website, domain, environment and form public identifiers are public. Knowing one grants nothing: every dashboard request checks the session and the caller's permission in the workspace, and intake derives the workspace from the form's public ID on the server, then checks the form, website, verified domain, eligibility itself (`collectionBlockers`). Verification tokens are published in public DNS by design; they are stored as is, never logged, and returned only to people with `websites.verify`, only while unexpired.

## Two host names

The dashboard API and the public forms are served by one process on two host names. `APP_ORIGIN` serves the dashboard and `/api/v1`; `PUBLIC_ORIGIN` serves only `/f/:publicId`, its assets, the embed script and `/api/v1/public/forms/:publicId/submissions`. Each host refuses the other's routes, unknown host names get nothing, and the public host drops any cookie and never sets one, so the dashboard's host-only session cookie can't be used there. Forwarded host headers are believed only from proxies named in `TRUST_PROXY`. See [api/public-forms.md](api/public-forms.md).

## The production gate

A response counts as real (`environment: 'production'`) only when the form is live and its website active with a verified domain, and the workspace is eligible under the one rule `collectionBlockers`: no support hold (`organizations.collectionHold`), Nithly's agreements accepted by an owner with a verified email (`privacy_settings.agreementsAccepted`; versions from `TERMS_VERSION`/`DPA_VERSION`), the privacy details complete and retention confirmed. Workspaces activate themselves; support only places or lifts holds (`pnpm support:approve-collection`). Newer agreement versions never remove eligibility. Intake checks all of this inside its transaction; the hosted page shows a closed form otherwise. Test responses are never gated and never count. See [runbooks/collection.md](runbooks/collection.md).

## Planned, not built

The tracking script, analytics and event intake; conversion reporting; contacts; campaigns; automation beyond team notifications; API keys; installation detection; more than one domain per website; an activity screen for audit events; an Administrator role, role changes and ownership transfer; session management and MFA.
