# Contacts API

The people a business is in touch with: one contact per email address in a workspace. Contacts are kept apart from form responses, which are the record of what was sent, and from analytics.

All endpoints are under `/api/v1/organizations/:orgId`, need a signed-in session and check the caller's permission ([authorization.md](../authorization.md)). Writes need the dashboard `Origin`. Schemas are in `packages/contracts/src/contacts.ts`. **Search text and email addresses travel in a request body, never in a path or query.** Someone outside the workspace gets 404; someone inside without the permission gets 403.

## Contacts: `/contacts`

| Method and path                                                       | Permission           | Success                                                                                                   | Notable errors                                                                |
| --------------------------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `POST /search`                                                        | `contacts.read`      | 200 `contactPage`                                                                                         | 422                                                                           |
| `GET /options`                                                        | `contacts.read`      | 200 `contactOptions`: people, tags, forms, websites and views for the list                                |                                                                               |
| `GET /for-response/:submissionId`                                     | `contacts.read`      | 200 `responseContact`; `contact` is null when there is none                                               |                                                                               |
| `POST /`                                                              | `contacts.create`    | 201 `contactDetail`; repeat-safe by `operationId`                                                         | 409 `contact_exists` (with `contactId`), 422                                  |
| `GET /:contactId`, `GET /:contactId/activity`                         | `contacts.read`      | 200 `contactDetail`; 200 `contactActivityPage` (`cursor` for older entries)                               | 404                                                                           |
| `PATCH /:contactId`                                                   | `contacts.edit`      | 200 `contactDetail`; `revision` is required to change the email or details                                | 409 `stale_contact`, `contact_exists`, `contact_restricted`                   |
| `POST /:contactId/suggestions/:property`                              | `contacts.edit`      | 200 `contactDetail`; `use: true` takes the newer value, `false` dismisses it                              | 409 `contact_restricted`                                                      |
| `POST /:contactId/marketing`                                          | `contacts.edit`      | 200 `contactDetail`; subscribing needs a `note` saying how the business knows                             | 409 `contact_restricted`, 422 (no `note`, or no email)                        |
| `POST /:contactId/restrict`, `/unrestrict`                            | `contacts.edit`      | 200 `contactDetail`; repeat-safe                                                                          |                                                                               |
| `PUT /:contactId/owner`                                               | `contacts.assign`    | 200 `contactDetail`; the owner must be a member who can see contacts                                      | 409 `contact_restricted`, 422                                                 |
| `POST /:contactId/notes`, `PATCH`, `DELETE /:contactId/notes/:noteId` | `contacts.edit`      | The note is on the timeline. Only its author edits it; someone with `contacts.delete` can remove any note | 403, 404                                                                      |
| `DELETE /:contactId`, `POST /:contactId/restore`                      | `contacts.delete`    | Moves to Recently deleted for 30 days, or back                                                            | 409 `contact_restricted`, 503 `unavailable`                                   |
| `POST /:contactId/erase`                                              | `submissions.delete` | 200 `contactErased`: the contact and every response of theirs, for good                                   | 422 (`confirm` isn't the address), `too_many_records`, 503 `deletion_pending` |
| `POST /bulk`                                                          | The action's own     | 200 `bulkResult` (`changed`, `skipped`), for at most 100 contacts                                         | 403                                                                           |

- **Search** matches the start of words in names, company, job title and email, and the digits of a phone number. Every word must match. Filters, sorting (`lastActivityAt`, `createdAt` or `name`) and paging (20, 50 or 100 rows) are in `contactSearch`. Totals stop at 10,000 with `more: true`, and paging reaches 10,000 rows deep.
- **By campaign.** `campaign` limits a search or an export to people who responded through one campaign, by period, attribution model and whether they were new. It also needs `campaigns.read` ([campaigns.md](campaigns.md#who-the-contacts-are)). Timeline entries name the campaign only for callers who have it.
- **Creating from a response.** `submissionId` links a response that has no email to a new contact. It also needs `submissions.read`.
- **Confirming an erasure.** `confirm` is the contact's address, or `ERASE` for a contact without one.
- **Who may see responses.** `submissionId` in timelines and provenance is null for a caller without `submissions.read`. The form's name still shows.

## Tags and views

| Method and path                                 | Permission                                                         |
| ----------------------------------------------- | ------------------------------------------------------------------ |
| `POST /contact-tags`                            | `contacts.edit`                                                    |
| `PATCH`, `DELETE /contact-tags/:tagId`          | `contacts.settings`                                                |
| `POST /contact-views`, `PUT`, `DELETE /:viewId` | `contacts.read` for one's own; `contacts.settings` for shared ones |

Workflows can add tags too ([automation.md](automation.md)): only to a contact that exists, never past its limit, and never to a restricted one.

A view keeps filters, sorting and columns. It never keeps search text.

## Import: `/contact-imports`

All need `contacts.import`. One import runs at a time in a workspace.

| Method and path           | Does                                                                                                             | Notable errors             |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `POST /`                  | Takes a CSV as a raw `text/csv` body: UTF-8, at most 5 MB, 10,000 rows and 60 columns. The file isn't kept       | 422 `import_invalid`, 413  |
| `GET /`, `GET /:importId` | Recent imports; one import with its columns, choices, counts and problems                                        | 404                        |
| `PUT /:importId/options`  | Matches columns, says what to do with existing contacts, adds tags, records marketing; answers what would happen | 422                        |
| `POST /:importId/start`   | Runs it in the background                                                                                        | 409 `import_running`       |
| `GET /:importId/skipped`  | The skipped rows with reasons, as a CSV                                                                          |                            |
| `DELETE /:importId`       | Throws away a file that was never imported                                                                       | 409 `conflict` once it ran |

- `existing: "fill"` (the default) fills only empty details; `"update"` replaces them.
- A row's contact and its result commit together, so an interrupted import resumes without repeating anyone. Rows without an email can't be recognised again: importing the same file twice adds them twice, and `withoutEmail` counts them.
- An import never lifts an opt-out. A row for someone in Recently deleted restores them.
- Imported rows are removed after 7 days, and when the person is erased.

## Export: `POST /contact-exports`

Needs `contacts.export`. Takes chosen `ids`, or a search, and returns the same single-use `responseExport` as responses ([responses.md](responses.md#exports)), with the same protection against spreadsheet formulas. At most 10,000 rows. Restricted contacts are left out. Audited with counts only.

## How a response becomes a contact

A response is stored and acknowledged first. Making its contact is a background job (`contacts.sync`), so contacts can never delay or lose a response.

- **Which responses.** Accepted, not spam, not restricted, with an answer to the question that identifies the person by email. All three routes behave the same: hosted page, embed and API.
- **Matching** uses the exact email address, ignoring case, in one workspace. Nothing else merges people: not a phone number, a name, a device or an analytics reference.
- **Mapping.** A published version can say which questions fill which details (`contactMapping`). Where a form never said, only its single phone question is used. Labels are never read to guess.
- **The contact follows the response as it is now.** Marking spam, correcting, restricting and deleting a response all queue the same job, which recalculates. Jobs that repeat, arrive late or arrive out of order end the same way.

### Whose value wins

1. A value from a team member or an import is never changed by a response. A different answer is offered as a **suggestion**.
2. Between responses, the newest received one wins.
3. A value taken from a suggestion becomes the team's.

Each value carries `provenance`: who or what gave it, and when.

## Marketing

`marketing.status` is `subscribed`, `unsubscribed` or `not_set`. It comes from consent on forms and from what the team records, and is separate from analytics consent.

An opt-out is kept apart from the contact, as a digest of the workspace and address (`contact_suppressions`). It outlives the response, the contact and an erasure. A later form opt-in from that address doesn't lift it: the contact stays unsubscribed with `reviewNeeded`, until a member confirms with the person and records it. Nithly sends no marketing messages; a future sender must check this first.

## Deleting

|                                    | Contact                                         | Responses | Opt-out |
| ---------------------------------- | ----------------------------------------------- | --------- | ------- |
| Delete a contact                   | Recently deleted for 30 days, then gone         | Kept      | Kept    |
| Erase a contact, or the person     | Gone at once, with notes, timeline, import rows | Erased    | Kept    |
| Delete one response, or it expires | Kept; its timeline says the response is deleted | Erased    | Kept    |

- A new response from someone in Recently deleted brings their contact back.
- **503** means that the safety ledger is away ([recovery](../runbooks/recovery.md#the-ledger)). `deletion_pending`: the erasure is recorded and will be finished. `unavailable`: nothing was deleted; try again.
- After a contact is gone for good, correcting or re-reviewing an old response of theirs can make a new contact, because the response still names them. Erase the person to prevent that.
- Contacts are kept until deleted unless the workspace sets a period ([privacy.md](privacy.md), [retention](../runbooks/retention.md)).
