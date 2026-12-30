# Runbook: email from businesses

Workflows can email the people who respond to a business's forms ([api/automation.md](../api/automation.md)). This is Nithly's only email to people who aren't its users, so it has its own settings, limits and controls. Sign-in and team email don't depend on any of them.

Every control applies at once, without a deployment.

## One provider account

All of Nithly's email goes through **one Resend team** (owner decision, 30 December 2026). This stream has its own API key, its own sending subdomain, limits and stop switch. **That isn't full isolation.** These are shared by everything the team sends:

- **Quota.** Of the free plan's 100 emails a day and 3,000 a month, 40 and 1,200 are kept for sign-in and team email. This stream never uses them, and when the other streams use more than was kept, it gives up as much of its own share. It also stops when Resend refuses sign-in email or says the quota is used up.
- **Speed.** 10 requests a second for the team. This stream uses at most 4, and team notifications 3.
- **The suppression list.** An address that bounced from one stream is refused for all, sign-in included.
- **Suspension.** If Resend suspends the team over bounces or complaints, sign-in email stops too. That is why this stream stops itself long before Resend's thresholds.

### Moving to a separate team

Nothing in the code changes, only configuration:

1. `--action pause --reason provider_move`, and wait until `unanswered` is 0, a day at most: the new team doesn't know the old one's idempotency keys.
2. In the new team, add the sending subdomain, a key that can only send from it, and the webhook endpoint.
3. Change `CUSTOMER_RESEND_API_KEY`, `CUSTOMER_RESEND_WEBHOOK_SECRET` and, if the subdomain differs, `CUSTOMER_EMAIL_FROM`. Keep `CUSTOMER_EMAIL_SECRET`: who stopped is known by it. Restart.
4. Copy the old team's suppression list to the new one. Nithly knows only the addresses its own webhook reported.
5. `--action limits --set reserve-daily=0 --set reserve-monthly=0`, with the new plan's `provider-daily` and `provider-monthly`. With no reserve, trouble with sign-in email no longer stops this stream.
6. `--action resume --found provider_moved`.

Another provider needs a new transport in `src/platform/mail/mail.ts` and its reports in `src/modules/messaging/`.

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

- `GET /api/v1/health/email` answers `{ ok, problems }`. It is 503 for a problem that needs someone now, and 200 for `nearly_full`, `held` and `unconfirmed`. Point an uptime monitor at it.
- `GET /api/v1/health/account-email` is the same for sign-in and team email: 503 when Resend refuses it, its quota is used up, or three in a row failed. Watch it even while this stream is off.
- Processes that run jobs log `email_health` and `mail_health` once a minute, as a warning when something is wrong, and `email_alert` when something happens.

| Problem       | Means                                                                               | Do                                                                                   |
| ------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `unverified`  | This may be a restored database, or no server looked after this email for an hour   | [After restoring a backup](#after-restoring-a-backup)                                |
| `paused`      | Stopped for everyone, by support or by itself                                       | Find out why below, then `resume`                                                    |
| `refused`     | Resend refuses the key, the sender or the account                                   | Check Resend at once: sign-in email may be affected                                  |
| `quota`       | The team's quota is used up. Sign-in email is affected too                          | Raise the plan or lower the limits. It clears by itself at the next UTC day or month |
| `stuck`       | Emails begun over 2 hours ago and not settled                                       | Check that jobs run ([jobs.md](jobs.md))                                             |
| `unreported`  | Emails were accepted, and for an hour Resend has reported nothing about any of them | Check the webhook in Resend, and `report_refused` alerts: bounces aren't being seen  |
| `unconfirmed` | Over the last day, some emails may or may not have been sent                        | Nothing for a few. Many mean Resend isn't answering                                  |
| `nearly_full` | 80% of this stream's daily or monthly limit                                         | Decide whether to raise it                                                           |
| `held`        | One workspace or workflow or more is held                                           | Review it below                                                                      |

## Stopping

```sh
--workspace <id> --action hold --reason <code> --workflow <id>   # one workflow
--workspace <id> --action hold --reason <code>                   # one business
--action pause --reason <code>                                   # everyone
```

Nothing more is handed to Resend from that moment. An email already handed over can't be called back. Waiting ones go if sending starts again within 12 hours of the response, and are otherwise recorded as not sent.

### When it stops by itself

It stops as little as ends the trouble, and goes further only when that wasn't enough. Over 30 days:

| Stops            | Complaints                                                    | Bounces                                                   |
| ---------------- | ------------------------------------------------------------- | --------------------------------------------------------- |
| **One workflow** | 2                                                             | 3 when that is 10% or more, or 10 when that is 4% or more |
| **A workspace**  | 3                                                             | 6 when that is 10% or more, or 15 when that is 4% or more |
| **Everyone**     | 3, or 2 about different workspaces when that is 0.06% or more | 5 when that is 3% or more                                 |

- A workspace is also held when a second workflow of it is.
- **Everyone** is counted without workflows and workspaces that are already stopped, since they can't add to it. So one business alone doesn't stop the others. The exception is when the account itself is in danger: at 5 complaints, or 15 bounces that are 4% or more, whoever they are about.
- Before that point support gets a `platform_watch` alert.
- Everyone is also paused when Resend suspends the key.
- A few emails count as 20 for a workflow or workspace, and as 50 or 100 for everyone, so one early bounce stops nobody. Gmail reports no complaints: their absence proves nothing.

### Starting again

Nothing that was stopped starts by itself. Only support does it, and says what was wrong, as a code:

```sh
--workspace <id> --action release --found <code> [--workflow <id>]
--action resume --found <code>
```

- First look at which form the addresses came from, whether real people typed them, and whether one API key sent them.
- What was counted by then isn't held against anyone again.
- A workspace that was held by itself starts again at the daily limit of a new one.
- `resume` refuses while it isn't known whether a backup was restored, while emails from before a restore aren't settled, and while sign-in email isn't getting through on the same Resend team.

## Limits

```sh
--action limits --set <name>=<n|default> [--set …]   # everyone
--workspace <id> --action limit --daily <n|default>  # one workspace
```

They apply to the next email on every server, without a restart, and each change is kept with who made it and why. The report shows what applies. A value outside its bounds, or a reserve as large as the plan, is refused.

There are three kinds, and they aren't the same thing:

- **What the provider allows.** Set these to the Resend plan whenever it changes.
- **What stops abuse.** These protect people and the sending domain. Paying more is no reason to raise them.
- **What a plan includes**, for a future subscription. **There is none yet.** When there is, it is a separate check on what a workspace has bought, and can only lower what these allow.

| Name                                                            | Kind     | Usual                                 |
| --------------------------------------------------------------- | -------- | ------------------------------------- |
| `provider-daily`, `provider-monthly`                            | Provider | 100, 3,000 (Resend's free plan)       |
| `reserve-daily`, `reserve-monthly`                              | Provider | 40, 1,200                             |
| `daily`, `monthly`, `per-second`                                | Provider | As configured                         |
| `workspace-daily`, `new-workspace-daily`                        | Abuse    | As configured                         |
| `new-workspace-days`                                            | Abuse    | 7                                     |
| `recipient-form`, `recipient-workspace`, `recipient-everywhere` | Abuse    | 1, 2, 3 in 24 hours                   |
| `burst-count`, `burst-minutes`                                  | Abuse    | 30 in 10 minutes, for one form or key |
| `test-person-hourly`, `test-workspace-daily`                    | Abuse    | 5, 20                                 |
| `start-hours`, `finish-hours`                                   | Time     | 12, 23                                |
| `unattended-minutes`                                            | Safety   | 60                                    |

`finish-hours` can't go above 23: Resend ignores a repeat for 24 hours, so a repeat never becomes a second email.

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

A restored database has forgotten who was emailed, who asked to stop, and what was turned off since the backup.

### What Nithly does by itself

Servers note every minute which database this is and that they saw it. When a server finds an old note, another database's note, or one older than it has seen, **it sends no email from businesses** until support says what happened. That check is part of letting each email go, so not even the first one gets out. `/health/email` says `unverified`, and `email_alert` says `database_unverified`.

It notices when the database was dropped or replaced, when the backup is over an hour old, or when any server kept running through the restore. **It can't notice** a backup under an hour old, put back into the same collections, with every server restarted. So always run step 3.

An hour without any server also stops this email, though nothing was restored. Then run `--action not-restored`.

### What to do

1. **Stop every server**, so nothing runs against the restored database.
2. **Restore into an empty database.** Collections made after the backup must not survive beside it.
3. **Run** `--action restored`. It pauses all of these emails, settles that no response up to this moment is ever emailed about, and has every workspace wait until it is checked.
4. **Start the servers.** Emails that were due are settled as `unconfirmed` (`database_restored`), without asking Resend. This takes up to 15 minutes.
5. **Put back what the backup lacks**, below.
6. **If businesses send lost responses again** through the API, let them do so now, then run step 3 once more. A response sent again is a new one, and would otherwise be confirmed a second time.
7. **Wait** until the report shows `waitingFromBeforeRestore` 0.
8. **Run** `--action resume --found <code>`. Still nothing is sent.
9. **Let workspaces send again** one at a time with `--workspace <id> --action checked`, starting with a workspace of your own, or all with `--action all-checked`. Follow the first emails.

### What the backup lacks

Search the server's logs from the backup's time on for `"event":"audit"`. Each audited change is there with its action, workspace and record, so what was changed can be found although the database forgot it. A line can also name a change that was rolled back, so compare before you repeat it.

| Lost since the backup                           | Found in                                       | Then                                                                                                              |
| ----------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Workflows paused or archived: they are on again | Logs, and `emailWorkflowsOn` in the report     | Pause them, or ask their owners, before the workspace is `checked`                                                |
| API keys revoked: they work again               | Logs                                           | Revoke them first, as soon as a server runs: until then such a key accepts responses                              |
| Members removed, roles and permissions changed  | Logs                                           | Repeat them next: until then those people have their old access                                                   |
| Contacts and responses erased                   | Logs, and [retention.md](retention.md#backups) | Erase them again                                                                                                  |
| Holds, blocks, limits and pauses by support     | Tickets                                        | Repeat them. They aren't in the server's logs                                                                     |
| Holds the protection made by itself             | `email_alert` in the logs                      | Repeat them with `hold`                                                                                           |
| **People who asked a business to stop**         | **Nowhere**                                    | **They can't be recovered**, because logs never name people. Keep email workflows off where that isn't acceptable |
| Bounces and complaints                          | Resend                                         | Nothing: Resend refuses those addresses itself                                                                    |

### What is prevented, and what depends on people

| Risk                                              | Prevented by the software                                                                        | Depends on this procedure                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| A response from before is emailed about twice     | Yes after step 3. Before it, yes when the restore was noticed, and otherwise by Resend for a day | Step 3 in the one case that can't be noticed |
| A lost response is sent again and confirmed twice | No: it is a new response                                                                         | Step 6                                       |
| A workflow that was off sends again               | Nothing is sent before the workspace is `checked`                                                | Checking it                                  |
| Late reports from Resend                          | Yes. A report about an unknown email changes nothing, and a repeated one counts once             | –                                            |
| Late jobs                                         | Yes: each is settled without asking Resend                                                       | –                                            |
| Someone who stopped is emailed again              | **No**                                                                                           | Only as above                                |

`test/email-drill.mjs` rehearses this with real servers, `mongodump` and `mongorestore`, and fails if anyone is emailed twice. Rehearse it on the real database service too, before production.

## Replacing a secret

- **`CUSTOMER_EMAIL_SECRET`**: put the new one first and keep the old one after a comma. Links already sent, and people who stopped, are known by the old one, so **keep it for good**.
- **`CUSTOMER_RESEND_WEBHOOK_SECRET`**: both, separated by a comma, until Resend uses the new one.
- **`CUSTOMER_RESEND_API_KEY`**: replace it and restart.
