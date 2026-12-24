# Forms API

All endpoints are under `/api/v1/organizations/:orgId/forms`, need a signed-in session, and check the caller's permission in the workspace ([authorization.md](../authorization.md)). Writes need the dashboard `Origin`. Schemas are in `packages/contracts/src/index.ts` and `packages/contracts/src/forms.ts`; error bodies are `apiError` (`code`, `message`, `requestId`, optional `fields`).

| Method and path                     | Permission     | Success                                | Notable errors                                                    |
| ----------------------------------- | -------------- | -------------------------------------- | ----------------------------------------------------------------- |
| `GET /`                             | `forms.read`   | 200 `formPage`                         | 404                                                               |
| `POST /`                            | `forms.manage` | 201 `formDetail`; 200 when replayed    | 409 `form_limit` / `website_archived` / `operation_conflict`, 422 |
| `GET /:formId`                      | `forms.read`   | 200 `formDetail`                       | 404                                                               |
| `PATCH /:formId`                    | `forms.manage` | 200 `formDetail` (rename)              | 409 `stale_form` / `form_archived`, 422                           |
| `PUT /:formId/draft`                | `forms.manage` | 200 `formDetail`                       | 409 `stale_form` / `form_archived`, 413, 422                      |
| `POST /:formId/publish`             | `forms.manage` | 200 `formDetail` with a new version    | 409 `stale_form`, 422 with the draft's problems                   |
| `POST /:formId/close`, `/reopen`    | `forms.manage` | 200 `formDetail`; repeat-safe          | 409 `form_archived`                                               |
| `POST /:formId/archive`, `/restore` | `forms.manage` | 200 `formDetail`; repeat-safe          | 409 `form_limit` on restore                                       |
| `POST /:formId/test-submissions`    | `forms.manage` | 201; a test response against the draft | 409 `stale_form`, 422 with answer problems by field               |
| `GET /:formId/notifications`        | `forms.read`   | 200 `formNotifications`                | 404                                                               |
| `PUT /:formId/notifications`        | `forms.manage` | 200 `formNotifications`                | 409 `stale_form`, 422 when a recipient can't read responses       |

## Drafts, versions and field identities

- A form keeps one working **draft** and its `draftRevision`. Every save sends the revision it started from; a different value is refused with `stale_form`, so two people never overwrite each other silently.
- New fields and options are sent with `new_` references; the server gives them permanent IDs (`fld_…`, `opt_…`). A field's ID and type never change, and a removed ID is never reused, so stored answers always point at the question that was asked.
- **Publishing** copies exactly the draft at the `draftRevision` the person previewed into a new **version** (`form_versions`), which never changes afterwards. Responses record the version they answered. `problems` in `formDetail` lists what blocks publishing: a title, the success message, the marketing consent wording if the form asks for it, and field settings. No privacy text is required: a form may link a privacy policy, and a business may explain its privacy on its own website instead. Versions published before 2026-12-23 still hold a purpose, lawful basis and notice; reads ignore them.
- Publishing a closed form keeps it closed. Restoring an archived form returns it to closed if it was ever published, otherwise to draft. A website can have 50 forms that aren't archived.
- The draft request body is limited to 512 KB (`formRequestLimitBytes`), and a published form must fit the intake limit (`intakeBodyLimitBytes`, 128 KB) with its largest possible response.

## The `formDetail` response

- `links`: the hosted page and the embed script on `PUBLIC_ORIGIN`, or null when the server has no public host.
- `apiGuide`: when a live form has a public host, its server submission endpoint, published version, field keys, choice option IDs and consent wording. Available with `forms.read`. See [integrations](integrations.md).
- `website.productionEligible`: the website is active with a verified domain.
- `collection`: `{ ready, blockers }`, the one eligibility rule (`collectionBlockers`) for this form, in order of precedence: a support hold (`suspended`, `review_rejected`, `under_review`), then the agreements (`agreements_unavailable`, `agreements_not_accepted`), then `retention_unconfirmed`. A privacy policy is optional and never blocks. Real responses are taken only when the form is live, the website eligible and `collection.ready` is true ([privacy.md](privacy.md)).
- `versions`: the 20 most recent, newest first, with who published each.

## Test responses

`POST /:formId/test-submissions` answers the draft as it is now (with its `draftRevision`), stores the response in the development environment with a snapshot of that draft, never counts a conversion, and tells only the member who sent it.

## Notifications

`PUT /:formId/notifications` takes `revision` (the form's) and `userIds`: people who can read responses. When a production response is accepted, one job per response sends one short email per recipient, without answers; see [../runbooks/notifications.md](../runbooks/notifications.md).
