# Architecture (marketing API)

The Nithly marketing API is a NestJS application on Express with one MongoDB replica set. It is a modular monolith. Feature folders are grouped into bounded contexts. A folder's collections are reached only through its repositories, and other contexts reach a folder only through its `index.ts`. The rules, and the checks that enforce them, are in [engineering-standards.md](engineering-standards.md).

This document describes what is built. Planned work is marked as such.

## Layout

Code is organised by feature. Each feature folder holds its Nest module and splits by role:

- `*.controller.ts`: HTTP only. Validates input with the shared contract schemas (`Validate`) and reads the signed-in user from `@CurrentUser()`, after `SessionGuard` has checked the session. Permission checks stay in services, because they lock inside transactions.
- `*.service.ts`: the business rules and transactions.
- `*.repository.ts`: owns its collections and their document types. Only repositories call `.collection()`, and tenant collections are handed out through `tenant(collection, scope)` (see [Tenant scopes](#tenant-scopes)). Indexes are created by migrations ([Startup and migrations](#startup-and-migrations)).
- `*.module.ts`: wiring. Modules import the modules whose repositories or services they use; the graph has no cycles.

| Folder                          | Holds                                                                                                                                                                                                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/main.ts`, `src/app.ts`     | Startup, the root module, health checks, middleware order                                                                                                                                                                                                                                  |
| `src/config/`                   | The validated environment, in typed sections ([configuration.md](configuration.md))                                                                                                                                                                                                        |
| `src/database/`                 | The MongoDB client, `transaction()`, duplicate-key helpers, tenant collections, the migration runner and the privilege review; nothing about documents                                                                                                                                     |
| `src/migrations/`               | The ordered migrations, starting with `0001-baseline-indexes`                                                                                                                                                                                                                              |
| `src/common/`                   | HTTP errors and validation (`http.ts`), rate limits and their counters, answers for older dashboards (`older-dashboards.ts`)                                                                                                                                                               |
| `src/core/`                     | Users, workspaces and memberships: shared by access checks, the production gate and most features (a global module)                                                                                                                                                                        |
| `src/platform/`                 | `access/` (the single permission check and scopes; [authorization.md](authorization.md)), `audit/`, `crypto/`, `erasure/`, `jobs/` (queue, runner, events), `logging/`, `mail/`, `public-host/`, `tooling/`                                                                                |
| `src/modules/auth/`             | Sessions, sign-in (OpenID Connect and password), reset and registration links, `SessionGuard`                                                                                                                                                                                              |
| `src/modules/account/`          | Profile, password change, the last-opened workspace                                                                                                                                                                                                                                        |
| `src/modules/organizations/`    | Workspaces, members, invitations, the team directory, workspace limits                                                                                                                                                                                                                     |
| `src/modules/websites/`         | Websites, domains, verification, environments, DNS lookups, support domain recovery                                                                                                                                                                                                        |
| `src/modules/api-keys/`         | Website API key management, authentication, and server submission transport                                                                                                                                                                                                                |
| `src/modules/form-catalog/`     | Forms and published versions as stored data, shared by the modules below                                                                                                                                                                                                                   |
| `src/modules/forms/`            | Form editing, the contact mapping, publishing and lifecycle                                                                                                                                                                                                                                |
| `src/modules/submissions/`      | Intake, answer checks, attempt tokens, spam signals; responses, receipts, history, conversions and consent records                                                                                                                                                                         |
| `src/modules/hosted-forms/`     | The public form page, its assets, the embed script and JSON intake                                                                                                                                                                                                                         |
| `src/modules/notifications/`    | Team emails, their deliveries, spam review                                                                                                                                                                                                                                                 |
| `src/modules/responses/`        | The responses list, detail, search, CSV export and download codes                                                                                                                                                                                                                          |
| `src/modules/personal-data/`    | Finding, copying, correcting, restricting and deleting a person's data                                                                                                                                                                                                                     |
| `src/modules/contacts/`         | Contacts, their timeline, notes, tags, views, import and export; the job that keeps them in step with responses, and their hourly upkeep                                                                                                                                                   |
| `src/modules/suppressions/`     | Marketing opt-outs, kept apart from contacts and responses                                                                                                                                                                                                                                 |
| `src/modules/campaign-catalog/` | Campaign records, names, links, assets and expenses: their repository, and the small interface reports and contacts use to look campaigns up                                                                                                                                               |
| `src/modules/campaigns/`        | Campaigns, their states, links, names, assets, goals, budgets and results ([api/campaigns.md](api/campaigns.md)). Results are read from conversions, visits and timelines, never stored                                                                                                    |
| `src/modules/privacy/`          | Workspace privacy settings (policy link, response, contact and analytics retention), collection eligibility and support holds                                                                                                                                                              |
| `src/modules/retention/`        | The hourly sweep that erases expired responses                                                                                                                                                                                                                                             |
| `src/modules/reports/`          | Conversion counts and attribution by period, website, form, entry point and source, in the reporting time zone; reads `conversions` only. `conversion-counts.ts` is the one place conversions are counted, for reports and campaigns alike                                                 |
| `src/modules/analytics/`        | The tracking script, its ingest and limits, sessions and page views, attribution for submissions, traffic reports and the website Analytics panel                                                                                                                                          |
| `src/scripts/`                  | Maintenance and support commands, run with `runTool`: `db.ts` (migration status and apply), `approve-collection.ts`, `analytics-limit.ts`, `migrate-collection.ts`, `recover-domain.ts`, `clean-deliveries.ts`, `jobs.ts` ([runbooks/jobs.md](runbooks/jobs.md)), `provision-synthetic.ts` |

Request and response schemas live in `packages/contracts` and build before the server. `pnpm contract:export` writes them, the permission model and the host-name cases to `contract/api-contract.json`, and CI's `pnpm contract:check` fails when that file is out of date. `nithly-web` keeps its own schemas and a copy of that file, and its parity test fails when they differ. The repositories share no code and build independently.

## Collections

The integrations context owns `api_keys`, which holds key verifiers and revocation metadata. Its indexes cover unique verifiers and scoped website key lists. The context uses `api_key_lookup` to find the key, then intake uses `api_key` to scope the form and response to the authenticated workspace. The key records module performs permanent revocation in the website archive transaction.

| Collection                               | Holds                                                                                                                            | Key indexes                                                                                                                                                                                              |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `organizations`                          | Workspaces, with optional `seatLimit` and `websiteLimit` overrides                                                               | `{ createdBy, operationId }` unique                                                                                                                                                                      |
| `memberships`                            | One membership per person per workspace: owner or member, whether they are an administrator, and their own contact access if set | `{ orgId, userId }` unique                                                                                                                                                                               |
| `audit_events`                           | Who changed what, without personal data in details                                                                               | `{ orgId, occurredAt, _id }`; TTL on `purgeAt`                                                                                                                                                           |
| `websites`                               | Name, status (`active`/`archived`), revision, creator                                                                            | `website_operation` `{ orgId, createdBy, operationId }` unique                                                                                                                                           |
| `website_domains`                        | Host names attached to websites, live and released                                                                               | `verified_hostname` `{ hostname }` unique where `verified`; `live_hostname_per_workspace` `{ orgId, hostname }` unique where live; `live_primary_per_website` `{ websiteId, primary }` unique where live |
| `domain_verifications`                   | DNS challenges                                                                                                                   | `active_challenge_per_domain` `{ domainId }` unique where `active`                                                                                                                                       |
| `website_environments`                   | A website's two public identifiers. Only the `production` one is used; `development` is left from test mode                      | `{ websiteId, environment }` unique                                                                                                                                                                      |
| `jobs`, `job_attempts`                   | Queued work with references only, and each attempt's outcome                                                                     | `{ key }` unique; TTL on `purgeAt` (90 days after a job finishes)                                                                                                                                        |
| `forms`                                  | Name, status, the working draft and its revision, recipients                                                                     | `{ publicId }` unique; `{ orgId, createdBy, operationId }` unique                                                                                                                                        |
| `form_versions`                          | Published definitions, never changed after publishing                                                                            | `{ formId, version }` unique                                                                                                                                                                             |
| `submissions`                            | Responses: answers by field ID, the version answered, status, `retainUntil`                                                      | `{ receivedAt }`; `{ orgId, formId, environment, status, receivedAt }`; `{ orgId, email }` where present; `{ retainUntil }`                                                                              |
| `submission_receipts`                    | Replay receipts for one attempt (digests only)                                                                                   | TTL on `expiresAt` (7 days); `{ submissionId }`                                                                                                                                                          |
| `submission_events`                      | What happened to a response, without its answers                                                                                 | `{ orgId, submissionId, at }`                                                                                                                                                                            |
| `conversions`                            | One per accepted production response; counted or voided, with its entry point and attribution snapshot                           | `{ submissionId }` unique; `{ orgId, websiteId, status, occurredAt }`; `{ orgId, status, occurredAt }`                                                                                                   |
| `analytics_sessions`                     | One consented visit: random references, landing path, referrer host, channel, tags, device                                       | `{ environmentId, sessionId }` unique; by website and time; by visitor; TTL 13 months                                                                                                                    |
| `analytics_page_views`                   | One consented event: references, path, kind, time                                                                                | `{ environmentId, eventId }` unique; by website and time; by visitor; TTL 90 days                                                                                                                        |
| `visit_outcomes`                         | Which visit a response was sent in, and whether it counts: so a spam review corrects the visit                                   | `_id` is the response; `{ orgId, visitId }`; those not counted; TTL with the visit (migration 0012)                                                                                                      |
| `analytics_deletion_keys`                | One visitor's restricted deletion credential: a digest, the visitor reference and environment                                    | `_id` is the digest; `{ environmentId, visitorId }`; TTL with the visitor's latest visit (migration 0006)                                                                                                |
| `analytics_usage`                        | One website environment's UTC day: accepted and refused counts                                                                   | `{ environmentId, day }`; TTL 35 days                                                                                                                                                                    |
| `consent_records`                        | Marketing consent evidence, from a form, a team member or an import, and its withdrawal history                                  | `{ submissionId }` unique where present; `{ orgId, email }` where present; `{ contactId }` where present                                                                                                 |
| `contacts`                               | One person per address in a workspace: details with where each came from, status, owner, tags, sources, search words             | `contact_email` `{ orgId, email }` unique where present; by state with each order and filter; `{ orgId, state, searchTokens }`; `{ purgeAt }`                                                            |
| `contact_activity`                       | A contact's timeline: identifiers and what changed by name, never a previous value or an answer                                  | `{ orgId, contactId, at }`                                                                                                                                                                               |
| `contact_notes`                          | Notes by team members                                                                                                            | `{ orgId, contactId, createdAt }`                                                                                                                                                                        |
| `contact_tags`, `contact_views`          | The workspace's tags; saved filters, sorting and columns                                                                         | `{ orgId, key }` unique; `{ orgId, userId }`                                                                                                                                                             |
| `contact_imports`, `contact_import_rows` | An import's choices and counts; its rows, for 7 days                                                                             | one `running` import per workspace, unique; TTL on `expiresAt`                                                                                                                                           |
| `contact_suppressions`                   | Marketing opt-outs: a digest of workspace and address, the time and the kind of source                                           | `_id` is the digest; `{ orgId }`                                                                                                                                                                         |
| `campaigns`                              | A campaign: aim, owner, dates, goals, budget in its currency's smallest unit, revision                                           | `{ orgId, operationId }` unique; `{ orgId, createdAt }`                                                                                                                                                  |
| `campaign_names`                         | One `utm_campaign` value and the campaign it belongs to                                                                          | `{ orgId, name }` unique; by campaign                                                                                                                                                                    |
| `campaign_links`                         | A tracking link: destination, channel, five tags that never change                                                               | `{ orgId, five tags }` unique; `{ orgId, operationId }` unique; by campaign                                                                                                                              |
| `campaign_assets`                        | A form or page a campaign uses                                                                                                   | `{ orgId, campaignId, type, ref }` unique; `{ orgId, type, ref }`                                                                                                                                        |
| `campaign_expenses`                      | One dated amount spent                                                                                                           | `{ orgId, operationId }` unique; `{ orgId, campaignId, date }`                                                                                                                                           |
| `notification_deliveries`                | One per recipient per response, with status and a reason code                                                                    | `{ orgId, formId, createdAt }`; `{ submissionId }`                                                                                                                                                       |
| `privacy_settings`                       | A workspace's privacy details and confirmed retention                                                                            | `{ orgId }` unique                                                                                                                                                                                       |
| `export_tickets`                         | Single-use download codes, stored as digests                                                                                     | TTL on `expiresAt` (60 seconds)                                                                                                                                                                          |
| `schema_migrations`                      | One record per migration: status, attempts, timing, failure class                                                                | `_id` (the migration ID)                                                                                                                                                                                 |
| `schema_migrations_lock`                 | The migration lease                                                                                                              | `_id`                                                                                                                                                                                                    |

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

## Bounded contexts

`scripts/module-contexts.mjs` groups the feature folders:

| Context       | Folders                                                             |
| ------------- | ------------------------------------------------------------------- |
| identity      | `auth`, `account`, `organizations`                                  |
| websites      | `websites`                                                          |
| forms         | `form-catalog`, `forms`, `hosted-forms`                             |
| responses     | `submissions`, `responses`, `personal-data`, `retention`, `reports` |
| notifications | `notifications`                                                     |
| privacy       | `privacy`                                                           |
| integrations  | `api-keys`                                                          |
| suppressions  | `suppressions`                                                      |
| contacts      | `contacts`                                                          |
| campaigns     | `campaign-catalog`, `campaigns`                                     |
| analytics     | `analytics`                                                         |

Within a context, folders share repositories. Across contexts, a folder is imported only through its `index.ts`. That file exports the module and small interfaces such as `WebsiteCatalog`, `FormCatalog`, `CollectionGate`, `DeliveryRecords` and `ResponseRecords`, never a repository. ESLint enforces this, and `architecture.test` fails when a folder is missing from the map.

## Tenant scopes

A repository of workspace data takes a **scope**, never a bare workspace ID (`src/platform/access/scopes.ts`, `src/database/tenant-collection.ts`). `tenant(collection, scope)` returns a collection whose every read, write and delete is limited to the scope's workspace. A filter or document naming another workspace is refused as a defect.

Scopes can't be built from a caller's input. Each kind has one origin:

- **Member scope.** Only `AccessService.require` and `find` issue it, after confirming the caller's membership and the permission the operation needs.
- **System scope.** `systemScope(orgId, reason)` issues it from trusted stored data, for a fixed set of reasons:
  - `job`: the workspace stored on a job;
  - `public_form`: a published form's workspace;
  - `support_tool`, `workspace_creation` and `invitation`.
- **Cross-tenant scope.** `crossTenant(reason)` issues it for the few reads that span workspaces by design:
  - `public_form_lookup`, `verified_domain_uniqueness`, `own_memberships`, `invitation_link`, `export_ticket`, `retention_sweep` and `support_tool`.

Each file that issues a system or cross-tenant scope is listed, with its reasons, in `reviewedScopes` in `test/architecture.test.mjs`. Any new one is a review point. `test/collection-manifest.mjs` declares every collection: whether it is tenant data, whether it holds personal data, and what erasing a response does to it. `tenancy.test` calls every route across workspaces.

## Startup and migrations

`main.ts` runs these steps in order:

1. Validate the configuration.
2. Connect, then review the database user's effective privileges (a warning only).
3. Take the migration lock.
4. Apply pending migrations that aren't destructive.
5. Report ready.
6. Listen and run jobs.

Any failure stops the process with one log line and a reason code. Maintenance tools never migrate: they refuse a database with pending migrations. See [runbooks/migrations.md](runbooks/migrations.md).

## Events and jobs

Work that follows from an accepted outcome is a durable event on the job queue, which acts as the outbox (`src/platform/jobs/events.ts`). `Events.publish` runs inside the transaction that made the change, and queues one job per subscriber, keyed `<jobType>:<subjectId>`. The event and its jobs therefore commit together, each subscriber retries on its own, and a repeated publish adds nothing.

- Jobs carry the workspace and identifiers only. A subscriber receives a `job` system scope, and re-checks existence, permission and consent when it runs.
- `retract` cancels an event's waiting jobs.
- `submission.accepted` queues `submission.notify` (team email).
- `submission.changed` is published whenever a response is accepted, reviewed, corrected, restricted or loses consent. It queues `contacts.sync`, which makes the contact match the response as it is now, so repeated or out-of-order jobs end the same way.
- `member.removed` queues `contacts.unassign` and `campaigns.unassign`.

The jobs, how they retry, and how to watch and recover them: [runbooks/jobs.md](runbooks/jobs.md).

## Erasure

Deleting a response, by request or by retention, goes through one registry (`src/platform/erasure`). Every module that keeps something about a response registers a participant, and all of them run inside the caller's transaction:

| Participant     | Collections                                                                                 | What happens                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `responses`     | `submissions`, `consent_records`, `submission_events`, `submission_receipts`, `conversions` | Records deleted; conversions kept with `responseDeletedAt`; waiting jobs cancelled                          |
| `notifications` | `notification_deliveries`                                                                   | Records deleted                                                                                             |
| `contacts`      | `contacts`, `contact_activity`, `contact_notes`, `contact_import_rows`                      | One response: its timeline entry is marked deleted and the contact stays. The person: everything is deleted |
| `analytics`     | `visit_outcomes`                                                                            | The link to the visit is deleted; the visit keeps its number                                                |

Erasing a **person** also runs the contacts step for their address, in the same transaction. What is left of their conversions can no longer be tied to them ([api/campaigns.md](api/campaigns.md#deleting)). Their marketing opt-out (`contact_suppressions`) stays, as a digest, so nobody writes to them again by accident.

A job that is already running finds its response gone and stops (`submission_missing`), so nothing is recreated. `personal-data.test` checks that the registry covers every collection the manifest marks as erased or anonymised.

## Logging

Logs are JSON lines on standard output (`src/platform/logging/logger.ts`), at `LOG_LEVEL`. The fields are a fixed set:

- an event name and a request ID;
- the surface, route template, method, status and duration;
- the job type, ID, attempt and outcome;
- reason and error codes;
- variable names, never their values.

Values that don't look like codes are replaced when written. Request logs never hold paths with values, query strings, bodies, cookies, IP addresses or user agents. Errors returned to clients carry the request ID and a code, and never echo input.

## Older dashboards

The dashboard and the server deploy separately, in either order. The dashboard names the contract it reads in `Accept: application/json;v=2`. A request without it comes from an earlier dashboard, whose checks refuse unknown values, so it gets the same facts without what it can't read (`src/common/older-dashboards.ts`): an administrator appears as a member, and new permissions and fields are left out. This only removes detail. Authorization never depends on it, and a permission a client doesn't recognise grants it nothing.

## Identifiers are not credentials

Website, domain, environment and form public identifiers are public. Knowing one grants nothing: every dashboard request checks the session and the caller's permission in the workspace, and intake derives the workspace from the form's public ID on the server, then checks the form, website, verified domain, eligibility itself (`collectionBlockers`). Verification tokens are published in public DNS by design; they are stored as is, never logged, and returned only to people with `websites.verify`, only while unexpired.

## Two host names

The dashboard API and the public forms are served by one process on two host names. The API's host (`API_ORIGIN`, or `APP_ORIGIN` when unset) serves the dashboard's `/api/v1`, with CORS for `APP_ORIGIN` alone when the two differ; `PUBLIC_ORIGIN` serves only `/f/:publicId`, its assets, the embed script and `/api/v1/public/forms/:publicId/submissions`. Each host refuses the other's routes, unknown host names get nothing, and the public host drops any cookie and never sets one, so the dashboard's host-only session cookie can't be used there. Forwarded host headers are believed only from proxies named in `TRUST_PROXY`. See [api/public-forms.md](api/public-forms.md).

## The production gate

A response counts as real (`environment: 'production'`) only when the form is live and its website active with a verified domain, and the workspace is eligible under the one rule `collectionBlockers`: no support hold (`organizations.collectionHold`) and retention confirmed (a privacy policy link is optional). Workspaces activate themselves; support only places or lifts holds (`pnpm support:approve-collection`). Newer agreement versions never remove eligibility. Intake checks all of this inside its transaction; the hosted page shows a closed form otherwise. There is one kind of response: nothing in the product creates test data. Records stored by the earlier test mode keep `environment: 'development'`, never count, and expire. See [runbooks/collection.md](runbooks/collection.md).

## Planned, not built

Custom contact properties; merging contacts; automation beyond team notifications; installation detection; more than one domain per website; an activity screen for audit events; ownership transfer; session management and MFA.
