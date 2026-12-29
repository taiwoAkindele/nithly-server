# Websites API

All endpoints are under `/api/v1/organizations/:orgId/websites`, need a signed-in session, and check the caller's permission in the workspace ([authorization.md](../authorization.md)). Writes need the dashboard `Origin`. Schemas are in `packages/contracts/src/index.ts`; error bodies are `apiError` (`code`, `message`, `requestId`, optional `fields`).

| Method and path                              | Permission           | Success                                              | Errors                                                                                         |
| -------------------------------------------- | -------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `GET /`                                      | `websites.read`      | 200 `websitePage`                                    | 404                                                                                            |
| `POST /`                                     | `websites.create`    | 201 `website`; 200 when the same request is replayed | 403, 404, 409 `website_limit` / `website_exists` / `operation_conflict`, 422                   |
| `GET /:websiteId`                            | `websites.read`      | 200 `website`                                        | 404                                                                                            |
| `PATCH /:websiteId`                          | `websites.update`    | 200 `website`                                        | 403, 404, 409 `stale_website` / `website_archived`, 422                                        |
| `PUT /:websiteId/domain`                     | `websites.update`    | 200 `website`                                        | 403, 404, 409 `stale_website` / `website_archived` / `domain_verified` / `website_exists`, 422 |
| `POST /:websiteId/verification`              | `websites.verify`    | 201 `website` with a new code                        | 403, 404, 409 `website_archived` / `domain_missing` / `domain_verified`, 429                   |
| `POST /:websiteId/verification/check`        | `websites.verify`    | 200 `verificationCheck`                              | 403, 404, 409 `website_archived` / `domain_missing` / `no_active_verification`, 429            |
| `POST /:websiteId/archive`                   | `websites.lifecycle` | 200 `website`; repeat-safe                           | 403, 404                                                                                       |
| `POST /:websiteId/restore`                   | `websites.lifecycle` | 200 `website`; repeat-safe                           | 403, 404, 409 `website_limit`                                                                  |
| `POST /:websiteId/domains/:domainId/release` | `websites.lifecycle` | 200 `website`; repeat-safe                           | 403, 404, 422 when `confirmHostname` doesn't match                                             |

## Listing: `GET /`

Query `websitePageQuery`: `q` (name or host, up to 100 characters), `status` (`active` default, or `archived`), `sort` (`createdAt` default, or `name`), `direction` (`desc` default), `page`, `pageSize` (1–100, default 20).

The response is a page of `websiteRow` (`id`, `name`, `status`, `hostname` or null, `domainStatus` or null, `productionEligible`, `createdAt`) plus `usage`: the workspace's effective `limit`, its `active` websites (archived ones don't count) and how many are `available`.

## Adding: `POST /`

```json
{ "name": "Lagos shop", "domain": "https://lagosshop.ng/pricing", "operationId": "<uuid>" }
```

`domain` may be a host or a pasted address; the server keeps only the normalised host (`normalizeHostname` in `packages/contracts/src/hostname.ts`, with `hostname.cases.json` as its examples). In production, reserved test names (`.test`, `.example`, `.invalid`, `.local`, `example.com/.net/.org`) are refused.

`operationId` makes the request repeatable: sent again with the same name and domain, it returns the same website with 200; sent with different details it is refused with `operation_conflict`.

The website is created with its domain (unverified), a verification code and its public identifiers, in one transaction.

## The `website` response

- `revision`: send it back with `PATCH` and `PUT /domain`; a different value is refused with `stale_website`.
- `createdBy`: `{ id, name, email }`, or null when that account no longer exists.
- `domains`: the live domains, at most one in this release; empty after a release until a new domain is set. Each has `status` (`unverified` or `verified`), `verifiedAt`, and `verification` while unverified: `expiresAt`, `expired`, `lastCheckedAt`, `lastResult`, and `record` (`name`, `value`). **`record` is null unless the caller has `websites.verify` and the code is unexpired.** Once verified, `verification` is null and the code is never returned again.
- `releasedDomains`: the 10 most recent, with `reason`: `owner_released`, `domain_changed` or `support_recovery`.
- `readiness`: `domainVerified`, `productionEligible`, and `blockers` (`archived`, `no_domain`, `domain_unverified`). Production is eligible only for an active website with a verified domain. Installation and data collection are not reported; they arrive with intake.
- `environments`: public identifiers, not credentials. Only the `production` one is used; the other is left from the earlier test mode and collects nothing.

## Verification

Publish a TXT record named `_nithly-verification.<host>` with the value `nithly-verification=<token>`. Codes last 7 days. `POST /verification` replaces the current code.

`POST /verification/check` answers `{ result, website }`. A lookup outcome is a result, not an error:

| `result`            | Meaning                                                                                                    |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| `verified`          | The record matched and the domain is verified (also returned when it already was)                          |
| `not_found`         | No Nithly record at the name                                                                               |
| `mismatch`          | A Nithly record with another code                                                                          |
| `lookup_failed`     | DNS failed or timed out (5 s per try, two tries, 12 s overall)                                             |
| `expired`           | The code has expired; get a new one                                                                        |
| `code_replaced`     | A new code was issued, or the domain changed or was released, during the check                             |
| `claimed_elsewhere` | Another workspace has verified this host. Recovery is support-assisted ([runbook](../runbooks/domains.md)) |

The lookup happens outside any transaction. Success commits only if the same code is still active and unexpired, the website still active and the caller still allowed. Rate limits: 10 checks per website per 10 minutes, 60 per person per hour, and 10 new codes per website per hour (429 `rate_limited`).

## Domains

- `PUT /domain` `{ revision, domain }` sets a domain on a website with none, or replaces an unverified one (the old one is kept as released with `domain_changed`). A verified domain must be released first (`domain_verified`).
- `POST /domains/:domainId/release` `{ confirmHostname }` releases a verified or unverified domain, also while the website is archived. Production stops being eligible and the host can be verified again by any workspace, including this one with a new code.

## Audit events

Each change records one event in the same transaction: `website.created`, `website.renamed`, `website.domain_set`, `website.verification_issued`, `website.domain_verified`, `website.domain_released`, `website.archived`, `website.restored`, and, by support, `website.domain_recovered`. Refused and repeated requests record nothing.
