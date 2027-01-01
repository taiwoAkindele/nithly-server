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

- `session` links the response to the visitor's consented visit on your website (same website, active in the last 24 hours). Ask for it on your page **at the moment the form is sent** (example below), and not when the page loads. Your server passes it on at once; your API key never goes to the page. For a website key, use the tracking snippet from the issuing deployment.
- **It works once, for two minutes.** It shows that the visitor agreed to analytics when they sent the form. One that was asked for when the page loaded, stored, or used for an earlier response is too old: the response is accepted, with no source. If your server sends responses on later than that, they have no source. A retry with the same `Idempotency-Key` keeps the first answer and its source, however late it comes and whatever reference it carries: attribution is no part of what makes two requests the same, so it never causes `409`. Two responses sent with one reference at the same time are both accepted, and one of them gets the source.
- **If you integrated before January 2027,** check that your page asks for the reference on each submission. Its form hasn't changed (22 characters).
- `context` (campaign tags, landing page, referrer) is retired. It is still accepted, so nothing you send has to change, but it is ignored: a source is recorded only from a visit the visitor agreed to. An answer to a request with `context` and no such visit carries `Nithly-Attribution: ignored`.
- The visit is recorded as reported by your server.
- Attribution is optional. An invalid value is ignored, never refused: the response answers as usual, with `Nithly-Attribution: ignored`. It never creates, counts or removes a conversion.

On your page, when the form is sent:

```js
const visitReference = () =>
  new Promise((done) => {
    // The script may be blocked, or not loaded yet. Then there is no source, and the form goes on.
    setTimeout(() => done(null), 400);
    if (typeof window.nithly === 'function') window.nithly('session', done);
  });

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const session = await visitReference();
  const response = await fetch('/contact', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: form.elements.email.value, session }),
  });
  // Show the result.
});
```

On your server, with the idempotency key your server made for this response:

```js
await fetch(endpoint, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${process.env.NITHLY_API_KEY}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': key,
  },
  body: JSON.stringify({ answers: { email }, ...(session ? { attribution: { session } } : {}) }),
});
```

Use the callback. It answers after about 50 milliseconds, having read the visitor's choice a second time, so that a withdrawal in another tab at that moment counts. `nithly('session')` without one still returns a reference at once, but reads the choice only once.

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
