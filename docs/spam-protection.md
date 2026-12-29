# Spam protection of public forms

What protects public submissions today, what is missing, and what is needed before collection is open to every business. Evaluated on 29 December 2026.

## Today

| Protection                                                                                                                       | Hosted and embedded | API                                                   |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ----------------------------------------------------- |
| Answers checked on the server against the published form; body at most 128 KB                                                    | ✓                   | ✓                                                     |
| The form must be live, its website verified and the workspace eligible, checked as the response is stored                        | ✓                   | ✓                                                     |
| A signed attempt token from the form's own page, valid for 24 hours; one attempt stores one response                             | ✓                   | A secret key and an idempotency key                   |
| 120 page views in 5 minutes and 60 posts in 10 minutes for one visitor address                                                   | ✓                   | 300 in 10 minutes per key; 30 failed keys per address |
| At most 20 attempts in 10 minutes on one form from one address                                                                   | ✓                   |                                                       |
| Marked as spam: a hidden field filled in, or both of: sent within 3 seconds, more than 5 attempts in 10 minutes from one address | ✓                   | The business filters its own form                     |
| Spam is kept apart: no contact, conversion or email; a person can correct a mistake either way                                   | ✓                   | ✓                                                     |
| Support can put a workspace under review or suspend it at once                                                                   | ✓                   | ✓                                                     |

The limits count visitor addresses, so they depend on `TRUST_PROXY` being right. **That hasn't been proved on the hosting provider yet.**

## What it doesn't stop

1. **A script that reads the page and waits.** It leaves the hidden field empty, takes four seconds and sends 20 responses in 10 minutes from each address.
2. **Many addresses at once.** No limit covers a whole form or workspace, so a botnet can fill a form's list and, through it, contacts.
3. **Repeated or advertising text.** Answers aren't compared or scored.

None of these exposes data or reaches other workspaces. The cost is unwanted responses and contacts, and team emails about them.

## Recommendation

Judge each response by its risk, and involve the visitor only when the risk is real. A CAPTCHA script on every form isn't recommended: it slows pages on weak connections, sends every visitor to a third party, affects the business's own privacy notice, and would break forms that work without JavaScript.

| Step | What                                                                                                                                                 | Needed                                        |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 1    | Prove client addresses behind the real proxy (the header probe in [runbooks/vercel-render-atlas.md](runbooks/vercel-render-atlas.md))                | Before any production collection              |
| 2    | A ceiling for each form over all addresses, well above normal use. Past it, responses are still stored, but as spam to review, and nobody is emailed | Before collection opens to every business     |
| 3    | More weak signals from what is already received: the same text sent repeatedly, many links                                                           | Before collection opens to every business     |
| 4    | A setting per form: automatic (the default), or stricter                                                                                             | With step 3                                   |
| 5    | A challenge shown only to risky attempts, from a provider the owner approves, with a way through that needs no JavaScript or eyesight                | Only if steps 2 and 3 prove too little in use |

Steps 2–5 are a separate piece of work and aren't built. Pilot use, with businesses Nithly knows and support able to suspend a workspace, can start after step 1.
