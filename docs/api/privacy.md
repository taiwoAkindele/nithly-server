# Privacy settings API

Endpoints are under `/api/v1/organizations/:orgId/privacy`, need a signed-in session and check the caller's permission ([authorization.md](../authorization.md)). Writes need the dashboard `Origin`. Schemas are in `packages/contracts`.

| Method and path  | Permission       | Body                                                                             | Success               | Notable errors           |
| ---------------- | ---------------- | -------------------------------------------------------------------------------- | --------------------- | ------------------------ |
| `GET /`          | `privacy.read`   |                                                                                  | 200 `privacySettings` | 404                      |
| `PUT /details`   | `privacy.manage` | `controllerName`, `privacyEmail`, `privacyPolicyUrl` (https or null), `revision` | 200 `privacySettings` | 409 `stale_privacy`, 422 |
| `PUT /retention` | `privacy.manage` | `acceptedDays` (1–3,650), `spamDays` (1–90), `testDays` (1–90), `revision`       | 200 `privacySettings` | 409 `stale_privacy`, 422 |

## The `privacySettings` response

- `revision`: 0 until the first save. Every save sends the revision it saw; a different value is `stale_privacy`.
- `details`: the business responsible for the data, its privacy contact and policy link, or null until saved. Every form's hosted page shows them beside its notice. A null policy link means every form must link its own.
- `retention`: null until an owner confirms it; until then `defaults` apply (365 / 30 / 30 days). Changes apply to responses received afterwards; earlier responses keep their date.
- `approval`: Nithly's approval to take real responses, or null. Only support can give or withdraw it ([../runbooks/collection.md](../runbooks/collection.md)).
- `readiness`: `{ ready, blockers }`, the same blockers as a form's `collection`, counted for the workspace alone.

Saves are audited as `privacy.details_changed` (which settings changed, never their values) and `privacy.retention_changed` (the periods).
