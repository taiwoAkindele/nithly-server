# Public forms

Served only on `PUBLIC_ORIGIN`, a different host name from the dashboard. These routes never authenticate: the public host drops any cookie and never sets one. Nothing here is reachable on the dashboard host, and the dashboard's routes aren't reachable here ([../architecture.md](../architecture.md#two-host-names)).

| Method and path                                   | What it does                                                        |
| ------------------------------------------------- | ------------------------------------------------------------------- |
| `GET /f/:publicId`                                | The hosted form page; `?embed=1` for the version shown in an iframe |
| `POST /f/:publicId`                               | A response from that page, as a browser without JavaScript sends it |
| `POST /api/v1/public/forms/:publicId/submissions` | The same response as JSON, from the page's own script               |
| `GET /assets/forms/…`                             | The page's stylesheet and script (versioned, cached) and `embed.js` |

## The page

- A live form on an active website with a verified domain, in a workspace eligible for real responses (`collectionBlockers` empty), is shown with its questions, an optional marketing consent box that is never ticked in advance, and a privacy policy link if the form or workspace has one. Otherwise a published form says "This form isn't accepting responses right now"; drafts, archived and unknown forms look the same as a missing one.
- While a workflow confirms the form's responses and such emails really go, the page also has an unticked box, "Receive an email confirming your submission (optional)". Ticking it (`_confirmation`, or `confirmationEmail: true` in JSON) allows that one email. It isn't marketing consent, and leaving it out never affects the response.
- The page works without JavaScript. Problems are listed at the top, linked to their questions, and what the person typed comes back escaped.
- Public responses send `Referrer-Policy: same-origin`. Not `no-referrer`: under that policy browsers send `Origin: null` with the page's own form post, which the origin check refuses. Other sites still receive no referrer.
- Framing is allowed only by the website's verified domains (`Content-Security-Policy: frame-ancestors`); every other public response forbids framing. `embed.js` sizes an embedded form to fit; without it the iframe works at a fixed height.

While a restored backup is being checked, every form answers 503 with `Retry-After` and says that nothing was saved ([../runbooks/recovery.md](../runbooks/recovery.md#recovery-mode)).

## Stopping emails

`GET` and `POST /f/stop-emails/:token` stop one business's confirmation emails ([automation.md](automation.md#stopping)). The provider's reports also arrive on this host.

## Intake

- Each page carries a signed attempt token (`FORMS_SECRET`) for its form and version, valid for 24 hours. A resend of the same attempt (a refresh, a double click) gets the original outcome; the same attempt with different answers is refused (`submission_conflict`), so retries never create a second response, conversion or email.
- Answers are checked on the server against the published version. Bodies are limited to 128 KB. Hosted and embedded form posts require the public origin. Businesses sending responses from their own server use the [API key endpoint](integrations.md), which refuses any Origin header.
- Rate limits: 120 page views per client per 5 minutes, 60 posts per client per 10 minutes, and 20 responses per device per form per 10 minutes.
- Spam needs a strong signal (the hidden honeypot field) or two weak ones (sent within 3 seconds of loading, a burst from one device). Spam is kept 30 days, counts nothing and notifies no one.
- Success is shown only after the response, its receipt, conversion, consent record and notification job have committed together. The JSON endpoint answers only that the response was received.
