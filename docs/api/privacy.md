# Privacy settings API

Endpoints are under `/api/v1/organizations/:orgId/privacy`, need a signed-in session and check the caller's permission ([authorization.md](../authorization.md)). Writes need the dashboard `Origin`. Schemas are in `packages/contracts`.

| Method and path            | Permission       | Body                                                                       | Success               | Notable errors           |
| -------------------------- | ---------------- | -------------------------------------------------------------------------- | --------------------- | ------------------------ |
| `GET /`                    | `privacy.read`   |                                                                            | 200 `privacySettings` | 404                      |
| `PUT /details`             | `privacy.manage` | `privacyPolicyUrl` (https or null), `revision`                             | 200 `privacySettings` | 409 `stale_privacy`, 422 |
| `PUT /retention`           | `privacy.manage` | `acceptedDays` (1–3,650), `spamDays` (1–90), `testDays` (1–90), `revision` | 200 `privacySettings` | 409 `stale_privacy`, 422 |
| `PUT /contact-retention`   | `privacy.manage` | `days` (30–3,650, or null), `revision`                                     | 200 `privacySettings` | 409 `stale_privacy`, 422 |
| `PUT /analytics-retention` | `privacy.manage` | `pageViewDays` (1–396), `sessionDays` (30–760), `revision`                 | 200 `privacySettings` | 409 `stale_privacy`, 422 |

## The `privacySettings` response

- `revision`: 0 until the first save. Every save sends the revision it saw; a different value is `stale_privacy`.
- `details`: `{ privacyPolicyUrl }`, the workspace's privacy policy link or null. Optional: Nithly asks for no business name or privacy email, because it uses neither. A form's own link takes its place. When a form has a link, its hosted page shows one line under the button: "<workspace name> privacy policy", or just "Privacy policy" when embedded on the business's own site. With no link, nothing is shown.
- `retention`: null until an owner confirms it; until then `defaults` apply (accepted 365 days, spam 30). `testDays` governs only records left from the earlier test mode; the dashboard no longer shows it. Changes apply to responses received afterwards; earlier responses keep their date.
- `hold`: `review`, `rejected` or `suspended` when Nithly support has placed a hold, or null. The workspace sees the status only, never the reason or notes.
- `analytics`: `{ retention, defaults }`, how long analytics keeps page views and visits (defaults 90 and 396 days). Changes apply to what is received afterwards.
- `contactRetentionDays`: days without activity after which contacts move to Recently deleted, or null (the default) to keep them until deleted. It applies to contacts already stored. Response, contact and analytics retention are independent.
- `readiness`: `{ ready, blockers }`, the same blockers as a form's `collection`, counted for the workspace alone.

Legal agreements are completed at business onboarding, outside Nithly: nothing here records or requires them. Decisions recorded before 26 December 2026 stay on the settings as history (`agreementsAccepted`, `agreementDecisions`); nothing reads or writes them.

Saves are audited as `privacy.details_changed` (which settings changed, never their values), `privacy.retention_changed`, `privacy.contact_retention_changed` and `privacy.analytics_retention_changed` (the periods).

## Accounts and workspaces

Creating an account (`POST /api/v1/auth/password/registration/confirm`, or joining by invitation with `mode: "new"`) and creating a workspace (`POST /api/v1/organizations`) need no agreements. For one release they still accept an `agreements` value from earlier dashboards and ignore it; then the field is removed.
