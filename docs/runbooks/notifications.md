# Runbook: team notification emails

## What is sent

When a response is accepted, each recipient chosen on the form (people who can read responses; the form's creator by default) gets one short email: the form's and website's names and a link to the response in Nithly. **No answers, no respondent address.** Spam notifies no one; marking it genuine notifies once.

These go to the team. Emails to respondents are separate: [customer-email.md](customer-email.md).

## Turning email on

Email is off by default (`NOTIFICATION_EMAIL=off`), so a development server with a live provider never emails people by accident. Deliveries are then recorded as **skipped**.

To turn it on, set `NOTIFICATION_EMAIL=on`, `AUTH_MAIL_TRANSPORT=resend`, `RESEND_API_KEY`, and `AUTH_EMAIL_FROM` to a verified sender, with `JOB_RUNNER=on`. Use Mailpit (`AUTH_MAIL_TRANSPORT=mailpit`) in development and tests. **Turning it on in production is an owner decision.**

## Deliveries and failures

Each recipient's delivery is recorded (`notification_deliveries`) with a status and a short reason code, never a provider message or personal data; the form's Notifications settings show the recent ones.

- A temporary failure is retried with backoff, using the same idempotency key, so the provider sends at most one email per recipient per response.
- An uncertain outcome (a timeout after sending) is kept apart from a refusal; check the provider's dashboard before resending anything by hand.
- Just before sending, each recipient's permission is checked again; someone who lost access is **skipped** (`no_access`). A response marked spam or restricted meanwhile stops the rest.

To see a stuck notification: the `jobs` document with key `submission.notify:<responseId>` and its attempts.

Notifications use at most 15 of the free plan's 100 emails a day, so that they never take the room of sign-in email. More wait for room, a day at most, and are then recorded as `no_capacity`. The response is in the dashboard all the same. The limit is changed with `support:email-sending --action limits --set notifications-daily=<n>` ([customer-email.md](customer-email.md#limits)).
