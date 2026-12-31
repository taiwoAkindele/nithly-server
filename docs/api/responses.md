# Responses and personal data API

All endpoints need a signed-in session and check the caller's permission in the workspace ([authorization.md](../authorization.md)). Writes need the dashboard `Origin`. Schemas are in `packages/contracts/src/index.ts`. **Email addresses always travel in a request body, never in a path or query.**

## Responses of one form: `/api/v1/organizations/:orgId/forms/:formId/submissions`

| Method and path                               | Permission           | Success                                                    | Notable errors                 |
| --------------------------------------------- | -------------------- | ---------------------------------------------------------- | ------------------------------ |
| `GET /`                                       | `submissions.read`   | 200 `responsePage`                                         | 404, 422                       |
| `POST /search`                                | `submissions.read`   | 200 `responseSearchResult` (exact email, at most 100)      | 422                            |
| `POST /exports`                               | `submissions.export` | 201 `responseExport` (`url`, `rows`, `expiresAt`)          | 422 `export_too_large`         |
| `GET /:submissionId`                          | `submissions.read`   | 200 `responseDetail`                                       | 404                            |
| `POST /:submissionId/spam`, `/not-spam`       | `submissions.manage` | 200 `reviewResult`; repeat-safe                            | 404                            |
| `PATCH /:submissionId/answers`                | `submissions.manage` | 200 `responseDetail` (`correctAnswer`: `fieldId`, `value`) | 409 `response_restricted`, 422 |
| `POST /:submissionId/restrict`, `/unrestrict` | `submissions.manage` | 200 `restrictionResult`; repeat-safe                       | 404                            |
| `POST /:submissionId/withdraw-consent`        | `submissions.manage` | 200 `consentWithdrawal`                                    | 404                            |
| `DELETE /:submissionId`                       | `submissions.delete` | 200 `{ ok: true }`                                         | 404, 503 `deletion_pending`    |

- **Listing.** Query `status` (`accepted` default, or `spam`), `from`/`to` (ISO times, at most 366 days apart; 30 days by default), `page` (≤ 500) and `pageSize` (20, 50 or 100). The total is exact; paging reaches at most 10,000 rows deep.
- **Detail.** Answers are read with the version that was answered: `label`, `type`, `values` (option labels) and `raw` (stored values, for a correction). It includes the conversion, marketing consent and its wording, team email deliveries, the history (without answers), `restricted`, `corrections` (field, time and person, never the old value) and `retainUntil`.
- **Spam review.** Marking spam voids the conversion and stops waiting emails; marking it back restores the conversion and notifies once.
- **Corrections** are checked against the question as it was asked. Correcting the email question also updates the response's and the consent record's address. A restricted response can't be corrected.
- **Restriction** keeps the response readable here but leaves it out of CSV exports and team emails, stops corrections, and holds it past its retention date until lifted.
- **Deletion** erases the answers, consent record, history and receipts, cancels waiting team emails, and leaves the conversion counted with `responseDeletedAt`. The contact stays; its timeline says the response is deleted ([contacts.md](contacts.md#deleting)). A repeated request for a deleted response still answers that it was received, for as long as receipts last.
- **503 `deletion_pending`** (these two, and erasing a contact): the deletion is recorded, but isn't done yet, because its record couldn't be copied to the safety ledger. Nithly finishes it by itself. Asking again finds the same deletion, and never makes a second.

A response's workflows and emails are found through [workflow runs](automation.md#execution-history-workflow-runs), by `submissionId`.

## Exports

`POST …/exports` takes the list's filters and returns `responseExport`: a single-use `ticket` that lasts 60 seconds, bound to the member who asked. The file is fetched with `POST /api/v1/exports/download` and `{ ticket }` in the body, so no address, history or proxy log carries the code. Only a digest of the code is stored. Another member gets 404 without using it; a signed-out request gets 401. The permission is checked again when the file is downloaded.

- **CSV** (responses): UTF-8 with a byte-order mark, every cell quoted, CRLF line endings, one column per question across versions, and cells beginning with tab or carriage return, or with `=`, `+`, `-` or `@` after any leading spaces, prefixed with `'` so spreadsheets don't run them. Restricted responses are left out. At most 10,000 rows; more is `export_too_large`. Audited as `submissions.exported` with counts.
- **JSON** (a person's copy, below): `personal-data-YYYY-MM-DD.json` with each response's form, website, time, status, answers as question and answer, marketing consent and `keptUntil`, and the person's contact: details with where each came from, sources, marketing records, notes and timeline. Audited as `personal_data.exported` with counts.

## One person's records: `/api/v1/organizations/:orgId/personal-data`

| Method and path          | Permission           | Body                 | Success                                     | Notable errors                                                    |
| ------------------------ | -------------------- | -------------------- | ------------------------------------------- | ----------------------------------------------------------------- |
| `POST /search`           | `submissions.read`   | `{ email }`          | 200 `personalData` (`total`, ≤ 500 records) | 422                                                               |
| `POST /exports`          | `submissions.export` | `{ email }`          | 201 `responseExport` for the JSON copy      | 404, 422 `too_many_records`                                       |
| `POST /withdraw-consent` | `submissions.manage` | `{ email }`          | 200 `consentWithdrawal`                     | 422                                                               |
| `POST /delete`           | `submissions.delete` | `{ email, confirm }` | 200 `personalDataDeleted`                   | 422 (confirm ≠ email), `too_many_records`, 503 `deletion_pending` |

Search finds responses by their exact address (case ignored), across the workspace's forms, only for forms with an email question. `contact` is the person's contact, for callers who also have `contacts.read`, and `unsubscribed` says whether they opted out of marketing. Deletion erases the contact with the responses, and keeps the opt-out. The download ticket stores response IDs, never the address. Above 500 records, the copy and deletion are refused and must be handled by support. See [../runbooks/personal-data-requests.md](../runbooks/personal-data-requests.md).
