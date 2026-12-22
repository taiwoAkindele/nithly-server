# Architecture (marketing API)

The Nithly marketing API is a NestJS application on Express with one MongoDB replica set. It is a modular monolith: each module owns its collections, and the others reach them only through its services.

This document describes what is built. Planned work is marked as such.

## Modules

| Module                    | File                                              | Owns                                                                   |
| ------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------- |
| Database                  | `src/database.ts`                                 | The MongoDB client, collection types, every index, and `transaction()` |
| Auth and password sign-in | `src/auth.ts`, `src/password-auth.ts`             | Users, sessions, sign-in attempts, registration and reset links        |
| Account                   | `src/account.ts`                                  | Profile, password change and the last-opened workspace                 |
| Organizations             | `src/organizations.ts`                            | Workspaces, memberships, invitations and their history                 |
| Access                    | `src/access.ts`                                   | The single permission check (see [authorization.md](authorization.md)) |
| Audit                     | `src/audit.ts`                                    | Audit events                                                           |
| Workspace policy          | `src/workspace-policy.ts`                         | A workspace's effective seat and website limits                        |
| Websites                  | `src/websites.ts`, `src/domain-lookup.ts`         | Websites, domains, verification challenges and environments            |
| Domain recovery           | `src/domain-recovery.ts`, `src/recover-domain.ts` | The support-only recovery of a domain claim                            |
| Public host               | `src/public-host.ts`                              | Which host name serves which routes; cookies dropped on the public one |
| Jobs                      | `src/jobs.ts`                                     | The durable job queue and runner (outbox, leases, retries)             |
| Forms                     | `src/forms.ts`                                    | Forms, drafts, published versions and test responses                   |
| Submissions               | `src/submissions.ts`, `src/answers.ts`            | Intake, answer checks, spam signals, receipts, conversions, consent    |
| Hosted forms              | `src/hosted-forms.ts`, `src/hosted-form.ts`       | The public form page, its assets, the embed script and JSON intake     |
| Notifications             | `src/notifications.ts`, `src/mail.ts`             | Team emails about responses, their deliveries, and spam review         |
| Responses                 | `src/responses.ts`                                | The responses list, detail, search and CSV export                      |
| Personal data             | `src/personal-data.ts`                            | Finding, copying, correcting, restricting and deleting a person's data |
| Privacy                   | `src/privacy.ts`, `src/approve-collection.ts`     | Workspace privacy settings and Nithly's approval for real responses    |
| Retention                 | `src/retention.ts`                                | The hourly sweep that erases expired responses                         |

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
- **Intake lock.** A production response writes the form, the website, its verified domain, the workspace and its privacy settings (`intakeSequence`) inside its transaction. A close, archive, domain release, withdrawn approval or removed privacy link committed at the same moment conflicts, and the retry refuses the response.
- **Review and change locks.** Spam review, correction, restriction and deletion of one response write that response (`reviewSequence`), so two actions on it serialize. Privacy saves send the settings revision and get `stale_privacy` when someone saved first.
- **Jobs commit with their cause.** A job is enqueued inside the transaction that makes it necessary, keyed uniquely (for example `submission.notify:<submissionId>`), so it exists exactly when the change committed. Runners claim jobs with a lease; a lost lease cannot overwrite the new holder's result. Delivery is at least once; email uses the provider's idempotency key.
- **Duplicate keys.** Unique indexes are named, and `duplicateOn(error, indexName)` maps a duplicate-key error to its meaning: a replayed create, a host already used in the workspace (`website_exists`), or a host verified by another workspace (`claimed_elsewhere`).

## Identifiers are not credentials

Website, domain, environment and form public identifiers are public. Knowing one grants nothing: every dashboard request checks the session and the caller's permission in the workspace, and intake derives the workspace from the form's public ID on the server, then checks the form, website, verified domain, privacy readiness and approval itself. Verification tokens are published in public DNS by design; they are stored as is, never logged, and returned only to people with `websites.verify`, only while unexpired.

## Two host names

The dashboard API and the public forms are served by one process on two host names. `APP_ORIGIN` serves the dashboard and `/api/v1`; `PUBLIC_ORIGIN` serves only `/f/:publicId`, its assets, the embed script and `/api/v1/public/forms/:publicId/submissions`. Each host refuses the other's routes, unknown host names get nothing, and the public host drops any cookie and never sets one, so the dashboard's host-only session cookie can't be used there. Forwarded host headers are believed only from proxies named in `TRUST_PROXY`. See [api/public-forms.md](api/public-forms.md).

## The production gate

A response counts as real (`environment: 'production'`) only when the form is live, its website active with a verified domain, the workspace's privacy details complete (business name, privacy contact, a policy link from the workspace or the form), its retention confirmed, and Nithly has approved the workspace (`organizations.collectionApproval`, set only by `pnpm support:approve-collection`). Intake checks all of this inside its transaction; the hosted page shows a closed form otherwise. Test responses from the dashboard's preview are never gated and never count. See [runbooks/collection.md](runbooks/collection.md).

## Planned, not built

The tracking script, analytics and event intake; conversion reporting; contacts; campaigns; automation beyond team notifications; API keys; installation detection; more than one domain per website; an activity screen for audit events; an Administrator role, role changes and ownership transfer; session management and MFA.
