# Runbook: email from businesses

Workflows can email the people who respond to a business's forms ([api/automation.md](../api/automation.md)). This is Nithly's only email to people who aren't its users, so it has its own settings, limits and controls. Sign-in and team email don't depend on any of them.

Every control applies at once, without a deployment.

## One provider account

All of Nithly's email goes through **one Resend team** (owner decision, 30 December 2026). This stream has its own API key, its own sending subdomain, limits and stop switch. **That isn't full isolation.** These are shared by everything the team sends:

- **Quota.** At the free plan's 100 emails a day, this stream stops at 60 by itself, which leaves 40 for sign-in and team email. Nothing makes the other streams keep to those 40.
- **Speed.** 10 requests a second for the team. This stream uses at most 4, and team notifications 3.
- **The suppression list.** An address that bounced from one stream is refused for all, sign-in included.
- **Suspension.** If Resend suspends the team over bounces or complaints, sign-in email stops too. That is why this stream stops itself long before Resend's thresholds.

To move this stream to another team, change `CUSTOMER_RESEND_API_KEY`, `CUSTOMER_RESEND_WEBHOOK_SECRET` and `CUSTOMER_EMAIL_FROM`. Nothing else changes. Do it while sending is paused, and wait until `unanswered` is 0, a day at most: the new team doesn't know the old one's idempotency keys. Another provider needs a new transport in `src/platform/mail/mail.ts` and its reports in `src/modules/messaging/`.

## Turning it on

1. In Resend, add a subdomain used for nothing else, with its SPF, DKIM and DMARC records, and make a key that can only send from it.
2. Add one webhook endpoint, `<PUBLIC_ORIGIN>/api/v1/public/email-events/resend`, for every `email.*` and `suppression.*` event.
3. **Confirm with Resend, in writing, that these emails are allowed** under its acceptable use policy: one automatic confirmation to someone who just sent a form, from a platform on behalf of its customers. Its policy asks that recipients have opted in. Until then, use Mailpit.
4. Set the variables ([configuration.md](../configuration.md#email-from-businesses)) and restart.
5. Allow the first workspaces:

```sh
pnpm support:email-sending --workspace <id> --action allow --operator <you> --reference <ticket>
```

Every command reports what it would do. Add `--apply --confirm <database>` to do it. Each needs who and why, and is audited.

To stop choosing workspaces, use `--action open`: every workspace may then send, except ones given `disallow`. `--action select` goes back.

## Looking

```sh
pnpm support:email-sending                     # everyone: settings, use, bounces, complaints, exceptions
pnpm support:email-sending --workspace <id>    # one workspace
```

- `GET /api/v1/health/email` answers `{ ok, problems }`. It is 503 for `paused`, `refused`, `quota`, `stuck` or `unknown`, and 200 for `nearly_full` and `held`. Point an uptime monitor at it.
- Processes that run jobs log `email_health` once a minute, as a warning when something is wrong, and `email_alert` when something happens.

| Problem       | Means                                                      | Do                                                                                   |
| ------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `paused`      | Stopped for everyone, by support or by itself              | Find out why below, then `resume`                                                    |
| `refused`     | Resend refuses the key, the sender or the account          | Check Resend at once: sign-in email may be affected. It clears by itself             |
| `quota`       | The team's quota is used up. Sign-in email is affected too | Raise the plan or lower the limits. It clears by itself at the next UTC day or month |
| `nearly_full` | 80% of this stream's daily or monthly limit                | Decide whether to raise it                                                           |
| `stuck`       | Emails begun over 2 hours ago and not settled              | Check that jobs run ([jobs.md](jobs.md))                                             |
| `held`        | One workspace or more is held                              | Review it below                                                                      |

## Stopping

```sh
--workspace <id> --action hold --reason <code>    # one business
--action pause --reason <code>                    # everyone
```

Nothing more is handed to Resend from that moment. An email already handed over can't be called back. Waiting ones go if sending starts again within 12 hours of the response, and are otherwise recorded as not sent.

### When it stops by itself

| Over 30 days | A workspace is held at                                    | Everyone is paused at                                         |
| ------------ | --------------------------------------------------------- | ------------------------------------------------------------- |
| Complaints   | 2                                                         | 3, or 2 about different workspaces when that is 0.06% or more |
| Bounces      | 3 when that is 10% or more, or 10 when that is 4% or more | 5 when that is 3% or more                                     |

A few emails count as 20 for a workspace and 50 for everyone, so one early bounce stops nobody. Gmail reports no complaints: their absence proves nothing.

Only support starts it again: `--workspace <id> --action release`, or `--action resume`. What was counted by then isn't held against anyone again. First look at which form the addresses came from, whether real people typed them, and whether one API key sent them.

## Limits

```sh
--workspace <id> --action limit --daily <n|default>
--action limits --daily <n|default> --monthly <n|default> --workspace-daily <n|default>
```

The configured values apply where none is set here. Never set them above what the plan leaves for sign-in and team email.

## A leaked API key

Someone with a business's website key can make Nithly send that business's fixed confirmation to addresses they choose. They can't change a word of it. Each address gets one a day per form, a key's 31st response in 10 minutes waits, and the workspace's daily limit caps the rest.

The business revokes the key on its website page, which also stops the emails still waiting. If it can't at once, hold the workspace. The key's responses are ordinary ones: the business deletes what isn't real.

## Someone who wants no email at all

```sh
pnpm support:email-sending --action block-address --operator <you> --reference <ticket>
# then type the address, press Enter, and end the input (Ctrl+D; on Windows Ctrl+Z, Enter)
```

The address is read from standard input, so it stays out of the shell's history. It stops these emails from every business, never sign-in, and is kept only as a keyed digest. `unblock-address` undoes it. An address Resend itself refuses is removed on Resend's list, and Nithly follows its report.

## After restoring a backup

A restored database has forgotten what was sent after the backup, so its waiting jobs would send again. **Do this before any server starts on it.**

1. **Stop every server**, so nothing runs against the restored database. If one must run, use `JOB_RUNNER=off`.
2. **Restore into an empty database.** Collections made after the backup must not survive beside it.
3. **Run** `pnpm support:email-sending --action restored --operator <you> --reference <ticket> --apply --confirm <database>`. It pauses all of these emails, and settles that no response up to this moment is ever emailed about.
4. **Start the servers.** Every email that was due is settled as `unconfirmed` (`database_restored`), without asking Resend.
5. **Put back what the backup lacks**, while still paused:
   - Workflows paused or archived since the backup are on again. Ask their owners, or pause them.
   - Holds, blocks and limits set since: repeat them from their tickets.
   - **People who stopped a business's emails since the backup can't be recovered from the database.** Resend still refuses those who bounced or complained.
   - Erasures since: repeat them ([retention.md](retention.md#backups)).
6. **If businesses send lost responses again** through the API, let them do so now, then run step 3 once more. A response sent again is a new one, and would otherwise be confirmed a second time.
7. **Wait** until the report shows `waitingFromBeforeRestore` 0. `resume` refuses before that.
8. **Run** `--action resume`, and follow the first emails.

If step 3 is forgotten, one thing still helps: Resend ignores a repeat for 24 hours, and Nithly tries nothing later than 23 hours after the response. Don't rely on it for responses that are sent again.

`test/email-drill.mjs` rehearses this with real servers, `mongodump` and `mongorestore`, and fails if anyone is emailed twice. Rehearse it on the real database service too, before production.

## Replacing a secret

- **`CUSTOMER_EMAIL_SECRET`**: put the new one first and keep the old one after a comma. Links already sent, and people who stopped, are known by the old one, so **keep it for good**.
- **`CUSTOMER_RESEND_WEBHOOK_SECRET`**: both, separated by a comma, until Resend uses the new one.
- **`CUSTOMER_RESEND_API_KEY`**: replace it and restart.
