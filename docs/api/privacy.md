# Privacy settings API

Endpoints are under `/api/v1/organizations/:orgId/privacy`, need a signed-in session and check the caller's permission ([authorization.md](../authorization.md)). Writes need the dashboard `Origin`. Schemas are in `packages/contracts`.

| Method and path   | Permission       | Body                                                                                                 | Success               | Notable errors                                                   |
| ----------------- | ---------------- | ---------------------------------------------------------------------------------------------------- | --------------------- | ---------------------------------------------------------------- |
| `GET /`           | `privacy.read`   |                                                                                                      | 200 `privacySettings` | 404                                                              |
| `PUT /details`    | `privacy.manage` | `privacyPolicyUrl` (https or null), `revision`                                                       | 200 `privacySettings` | 409 `stale_privacy`, 422                                         |
| `PUT /agreements` | `privacy.manage` | `termsVersion`, `dpaVersion` (the published ones), `decision` (`accepted` or `rejected`), `revision` | 200 `privacySettings` | 409 `stale_agreements` / `stale_privacy`, 422 `email_unverified` |
| `PUT /retention`  | `privacy.manage` | `acceptedDays` (1–3,650), `spamDays` (1–90), `testDays` (1–90), `revision`                           | 200 `privacySettings` | 409 `stale_privacy`, 422                                         |

## The `privacySettings` response

- `revision`: 0 until the first save. Every save sends the revision it saw; a different value is `stale_privacy`.
- `details`: `{ privacyPolicyUrl }`, the workspace's privacy policy link or null. Optional: Nithly asks for no business name or privacy email, because it uses neither. A form's own link takes its place. When a form has a link, its hosted page shows one line under the button: "<workspace name> privacy policy", or just "Privacy policy" when embedded on the business's own site. With no link, nothing is shown.
- `retention`: null until an owner confirms it; until then `defaults` apply (365 / 30 / 30 days). Changes apply to responses received afterwards; earlier responses keep their date.
- `hold`: `review`, `rejected` or `suspended` when Nithly support has placed a hold, or null. The workspace sees the status only, never the reason or notes.
- `agreements`: `current` (the published Terms and processing agreement versions, links and a summary of changes, or null before Nithly publishes them), `accepted` (the last versions accepted, which eligibility rests on), `latest` (the latest decision, accepted or rejected) and `updatePending` (newer versions published, no decision yet; never a blocker).
- `readiness`: `{ ready, blockers }`, the same blockers as a form's `collection`, counted for the workspace alone.

Accepting needs a verified email. Rejecting new versions is recorded and never stops collection; a workspace that never accepted any version can't collect. Every decision is kept.

Saves are audited as `privacy.details_changed` (which settings changed, never their values) `privacy.retention_changed` (the periods), and `privacy.agreements_accepted` or `privacy.agreements_rejected` (the versions).

## Agreements outside the Privacy page

- `GET /api/v1/agreements`, public: `publishedAgreements`, the versions and links shown before there is a session or a workspace. `account` (Terms and Privacy Policy) is null until `TERMS_*` and `PRIVACY_*` are both set; `workspace` (Terms and processing agreement) until `TERMS_*` and `DPA_*` are.
- Creating an account (`POST /api/v1/auth/password/registration/confirm`, or `POST /api/v1/invitations/:inviteId/join` with `mode: "new"`) needs `agreements: { termsVersion, privacyVersion }`, the published versions. Other versions are 409 `stale_agreements`, and the link stays usable. While they aren't published, sign-up is 503 `unavailable` and no account is created. The versions and time are stored on the account, audited as `account.agreements_accepted`.
- Creating a workspace (`POST /api/v1/organizations`) may carry `agreements: { termsVersion, dpaVersion }`. It is accepted in the same transaction, exactly as `PUT /agreements` would record it (verified email, 409 `stale_agreements`); a refusal creates no workspace. Without it, an owner accepts later on the Privacy page.
