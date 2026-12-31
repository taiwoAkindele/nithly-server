# Server-to-server form submissions

Open a live form's **Share → Use your own server** section for its public endpoint, published field keys, choice option IDs, and consent wording. A workspace owner manages keys under **Website → API keys**. Save the key as a server environment variable when it is created. The full key is displayed once. Keep it out of browser code, mobile apps, URLs and logs.

Each key belongs to one website in the deployment that issued it. Use one key for all forms on that website. For staging, create the key and forms in the staging dashboard and use its submission endpoints. The production API cannot authenticate a staging key. A website can have up to 25 active keys. Keys have no automatic expiry. To rotate a key, create the replacement, update your server, then revoke the old key. Archiving a website permanently revokes all its keys. A restored website needs new keys.

| Key                      | Submission requirements                                                             | Outcome                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Website (`nk_`)          | Live form, active website with a verified domain, and workspace eligible to collect | Response, conversion and configured team notifications in the issuing deployment |
| Legacy Live (`nk_live_`) | Same as a website key                                                               | Same as a website key                                                            |
| Former Test (`nk_test_`) | None: test keys stopped working on 29 December 2026                                 | `401 unauthorized`                                                               |

To test an integration, use a form of your own on a website you control. Responses through the API are ordinary responses, so they appear with the form's responses and make contacts; delete them when you're done.

## Request

```http
POST /api/v1/public/integrations/forms/{publicId}/submissions
Authorization: Bearer <server API key>
Idempotency-Key: <stable ID for this response>
Content-Type: application/json
```

Send the request to the public forms host. Omit the Origin header. In `answers`, use the keys or IDs shown in **Share → Use your own server**. For choice fields, send the option key or ID. For example, a form with a field labelled **Work email** accepts:

```json
{
  "answers": { "work_email": "ada@example.test" },
  "marketingConsent": true,
  "consentVersion": 2
}
```

Keys use the published label in lowercase, with each run of whitespace replaced by one underscore. Punctuation stays. For example, **What is your goal?** becomes `what_is_your_goal?`. Publishing a renamed label changes its key. IDs remain valid for the same field or option across label changes.

Use IDs when two fields or two options of the same field produce the same key. Send each field once. An unknown or ambiguous field key, or both the key and ID for a single field, returns `422 unknown_fields`. Invalid choice values return `422 validation_failed`. For retries, keep the original keys and values.

Show the published marketing consent wording with an unticked checkbox. Send literal `true` and the published version whose wording you displayed only if the respondent opts in. Omit both consent fields if the form offers no consent. The business is responsible for the privacy notice and spam filtering on its own form. Send only responses and approved form fields.

The idempotency header allows 8–100 ASCII letters, digits, underscores, hyphens, colons or periods. Generate a new value for each response, then reuse it and the same JSON when retrying. Receipts last seven days and are scoped to the website and form. You can replay a successful response with a replacement key for the same website, even after the form is republished. A new response is validated against the current published version.

### Attribution (optional)

```json
{
  "answers": { "...": "..." },
  "attribution": {
    "session": "<from nithly('session') on your page>"
  }
}
```

- `session` links the response to the visitor's consented visit on your website (same website, active in the last 24 hours). Read it on your page when the form is sent, `typeof window.nithly === 'function' ? window.nithly('session') : null`, and never wait for it. Your server forwards it; your API key never goes to the page. For a website key, use the tracking snippet from the issuing deployment.
- `context` (campaign tags, landing page, referrer) is retired. It is still accepted, so nothing you send has to change, but it is ignored: a source is recorded only from a visit the visitor agreed to. An answer to a request with `context` and no such visit carries `Nithly-Attribution: ignored`.
- The visit is recorded as reported by your server.
- Attribution is optional. An invalid value is ignored, never refused: the response answers as usual, with `Nithly-Attribution: ignored`. It never creates, counts or removes a conversion. A retry keeps the first attribution.

### Workflows and confirmation emails

Responses sent through the API start the form's workflows like any other, with the same limits. A workflow confirms by email only when the person asked for it:

```json
{ "answers": { "work_email": "ada@example.test" }, "confirmationEmail": true }
```

- **`confirmationEmail`** is optional. Send `true` only when the person, on your own form, chose to get this email, for example with an unticked box "Receive an email confirming your submission". Your business is responsible for that. Never send it for everyone, from a pre-ticked box, or because you have the address.
- Without it, or with `false`, the response is accepted and other actions run, but no confirmation is sent. It is separate from `marketingConsent`, and neither implies the other.
- Send only addresses that people typed into your form themselves, just now. Never import lists or send old responses again: they would get a confirmation.
- Don't also send your own confirmation.
- Keep the key secret. Whoever has it can have your confirmation sent to other people. Revoking it stops the emails still waiting.
- More than 30 responses in 10 minutes with one key are confirmed over a longer time. None is refused for it.

## Response

| Status                     | Meaning                                                                                                                                               |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `201`                      | Stored successfully. The JSON body is `{ "id": "<submission-id>", "received": true }`.                                                                |
| `200`                      | Already stored. The original body is returned with `Idempotent-Replayed: true`.                                                                       |
| `400`, `413`, `415`        | Malformed JSON, request body above the published-form size limit, or a content type other than `application/json`.                                    |
| `401 unauthorized`         | Missing, malformed, unknown or revoked key. Obtain a valid key for the website.                                                                       |
| `403 browser_not_allowed`  | The request carried an Origin header.                                                                                                                 |
| `404 not_found`            | The form could not be found for this website.                                                                                                         |
| `409 idempotency_conflict` | The same idempotency key was used with different data.                                                                                                |
| `409 form_changed`         | Review the current field keys and consent wording before retrying.                                                                                    |
| `409 form_closed`          | Collection is unavailable. Check the form, website and workspace readiness.                                                                           |
| `422`                      | Check the header and body, including required fields, unknown answer keys, or consent supplied to a form that offers none.                            |
| `503 unavailable`          | Nithly is checking a restored backup, and saved nothing. Wait for `Retry-After` and send the same request again, with the same key.                   |
| `429 rate_limited`         | Wait for `Retry-After`. Limits are 300 authenticated requests per key per 10 minutes and 30 failed authentications per client address per 10 minutes. |

All endpoint responses use `Cache-Control: no-store`. An error body has `code`, `message` and `requestId` and may include `fields`. Responses join the standard review, export, retention and personal data workflows. They do not include attribution or tracking context.

## Dashboard API

All key management routes require `integrations.manage` on the dashboard API host, with the usual session and write-origin checks. The base path is `/api/v1/organizations/:orgId/websites/:websiteId/api-keys`.

| Method                | Outcome                                                                                                                                                                                                                                                                          |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`               | `200` with `active` and up to 10 most recently `revoked` keys.                                                                                                                                                                                                                   |
| `POST /`              | `201` with `key` and the one-time `secret`. Send `name` (1–60 characters). Older clients may still send `environment: "production"`; `"development"` answers `422`. A full website returns `409 key_limit`. An archived website returns `404`. Creating a key is not idempotent. |
| `POST /:keyId/revoke` | `200` with the revoked key's metadata. Repeated revocation returns the same metadata.                                                                                                                                                                                            |

Unknown websites and inaccessible workspaces return `404`. Members with no key-management permission receive `403`. List and revoke work on archived websites. Read and revoke responses contain no secret or verifier.
