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

Shared request and response schemas live in `packages/contracts` and build before the server. `nithly-web` keeps a copy in `src/marketing/contracts.ts`; its test `contracts.parity.test.ts` fails when the two differ.

## Collections

| Collection             | Holds                                                              | Key indexes                                                                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `organizations`        | Workspaces, with optional `seatLimit` and `websiteLimit` overrides | `{ createdBy, operationId }` unique                                                                                                                                                                      |
| `memberships`          | One role per person per workspace                                  | `{ orgId, userId }` unique                                                                                                                                                                               |
| `audit_events`         | Who changed what, without personal data in details                 | `{ orgId, occurredAt, _id }`; TTL on `purgeAt`                                                                                                                                                           |
| `websites`             | Name, status (`active`/`archived`), revision, creator              | `website_operation` `{ orgId, createdBy, operationId }` unique                                                                                                                                           |
| `website_domains`      | Host names attached to websites, live and released                 | `verified_hostname` `{ hostname }` unique where `verified`; `live_hostname_per_workspace` `{ orgId, hostname }` unique where live; `live_primary_per_website` `{ websiteId, primary }` unique where live |
| `domain_verifications` | DNS challenges                                                     | `active_challenge_per_domain` `{ domainId }` unique where `active`                                                                                                                                       |
| `website_environments` | A production and a development identifier per website              | `{ websiteId, environment }` unique                                                                                                                                                                      |

Released domains stay as history. Nothing in the websites module deletes data; there is no website deletion in this release.

## Transactions and concurrency

- Every write that must be all-or-nothing runs in `Database.transaction()`, which uses `withTransaction`: snapshot reads, majority writes, automatic retries of transient errors and write conflicts. A transaction body must therefore be safe to run more than once, and must not call anything outside MongoDB. DNS lookups and email happen outside transactions.
- **Permission lock.** Inside a write transaction, `AccessService.require(..., { lock: true })` raises the caller's `memberships.accessRevision`. A role change or removal committed at the same moment conflicts, and the retry sees the new role.
- **Website lock.** Every website change raises `websites.revision` under its own conditions (for example `status: 'active'`). Changes to one website therefore serialize, and the browser sends the revision it saw so a stale page gets `stale_website`.
- **Limit lock.** Adding or restoring a website raises `organizations.websiteRevision`, so concurrent adds, restores and an operator's change to `websiteLimit` serialize. The count of active websites is read inside the same transaction.
- **Duplicate keys.** Unique indexes are named, and `duplicateOn(error, indexName)` maps a duplicate-key error to its meaning: a replayed create, a host already used in the workspace (`website_exists`), or a host verified by another workspace (`claimed_elsewhere`).

## Identifiers are not credentials

Website, domain and environment identifiers are public. Knowing one grants nothing: every dashboard request checks the session and the caller's permission in the workspace, and the future intake API will check the website's status, verified domains and allowed origins on the server. Verification tokens are published in public DNS by design; they are stored as is, never logged, and returned only to people with `websites.verify`, only while unexpired.

## Planned, not built

Forms, the tracking script, analytics and event intake; installation detection; allowed origins; more than one domain per website; an activity screen for audit events; an Administrator role, role changes and ownership transfer; session management and MFA.
