# Runbook: email from businesses

Workflows can email the people who respond to a business's forms ([api/automation.md](../api/automation.md)). This is Nithly's only email to people who aren't its users, so it has its own settings, limits and controls. Sign-in and team email don't depend on any of them.

Every control applies at once, without a deployment.

## One provider account

All of Nithly's email goes through **one Resend team** (owner decision, 30 December 2026). This stream has its own API key, its own sending subdomain, limits and stop switch. **That isn't full isolation.** These are shared by everything the team sends:

- **Quota.** Every email of every kind takes its place in one count before it goes, in this order: sign-in, then invitations and address checks, then team notifications, then this stream. On the free plan's 100 a day, 20 are for sign-in alone, 40 for it and security together, 15 for notifications, and at most 45 for this stream ([Limits](#limits)). Sign-in email is counted and never refused. When Resend says that the account used more than Nithly counted, from its own answers, the difference is taken off this stream first.
- **Speed.** 10 requests a second for the team. This stream uses at most 4, and team notifications 3.
- **The suppression list.** An address that bounced from one stream is refused for all, sign-in included.
- **Suspension.** If Resend suspends the team over bounces or complaints, sign-in email stops too. That is why this stream stops itself long before Resend's thresholds.

### Moving to a separate team

Nothing in the code changes, only configuration:

1. `--action pause --reason provider_move`, and wait until `unanswered` is 0, a day at most: the new team doesn't know the old one's idempotency keys.
2. In the new team, add the sending subdomain, a key that can only send from it, and the webhook endpoint.
3. Change `CUSTOMER_RESEND_API_KEY`, `CUSTOMER_RESEND_WEBHOOK_SECRET` and, if the subdomain differs, `CUSTOMER_EMAIL_FROM`. Keep `CUSTOMER_EMAIL_SECRET`: who stopped is known by it. Restart.
4. Copy the old team's suppression list to the new one. Nithly knows only the addresses its own webhook reported.
5. `--action limits --set separate-account=1`, with `daily` and `monthly` set to the new plan. The other streams' counts, and trouble with sign-in email, then no longer touch this one.
6. `--action resume --found provider_moved`.

Another provider needs a new transport in `src/platform/mail/mail.ts` and its reports in `src/modules/messaging/`.

## Who may be emailed

**Only people who asked for it.** Resend's policy (9 December 2026) requires every recipient to have opted in, without an exception for confirmations, and says that it approves no use cases and grants no exceptions. So no approval is waited for, and none exists. Instead:

- A form that confirms by email shows an unticked box, "Receive an email confirming your submission (optional)", and only while such an email would really go. It isn't marketing consent, and changes none.
- An API integration sends `confirmationEmail: true` when the person ticked its own box ([api/integrations.md](../api/integrations.md#workflows-and-confirmation-emails)). That is the business's to answer for.
- Without it the response is accepted, everything else runs, and the history says `confirmation_not_requested`.

## Turning it on

Businesses can write, publish and turn on confirmations at any time; the dashboard says that none are sent yet. Sending begins once, for every workspace:

0. **Counsel first.** Once this is on, the ledger also keeps a keyed digest of everyone who stops these emails or whose address bounces, whatever `LEDGER_OPT_OUTS` says. While that setting is `off` because counsel hasn't confirmed such digests, leave this off too.
1. In Resend, add a subdomain used for nothing else, with its SPF, DKIM and DMARC records, and make a key that can only send from it.
2. Add the webhook endpoint, `<PUBLIC_ORIGIN>/api/v1/public/email-events/resend`, for every `email.*` and `suppression.*` event ([Staging and production](#staging-and-production)).
3. Make the safety ledger ([recovery.md](recovery.md#the-ledger)) and set its variables with the others ([configuration.md](../configuration.md#email-from-businesses)). Restart.
4. Set the limits to the plan, if it isn't the free one.
5. **Start:**

```sh
pnpm support:email-sending --action start --operator <you> --reference <ticket>
```

Every command reports what it would do. Add `--apply --confirm <database>` to do it. Each needs who and why, and is audited.

`start` refuses while the provider isn't set up, the ledger doesn't know this database, a recovery isn't finished, or sign-in email isn't getting through. Responses from before it are never emailed about.

No workspace needs approval. To keep one from sending, use `--workspace <id> --action disallow`. `--action select` lets only workspaces given `allow` send, and `--action open` goes back.

### Staging and production

The free plan has **one webhook endpoint** for the whole team, so staging and production can't both have one at the same time.

1. **Before production**, point it at staging and run staging with `resend`. Send only to Resend's own test addresses (`delivered@`, `bounced@`, `complained@resend.dev`) and to the owner's. Check that each report arrives.
2. **Then set staging to `mailpit`**, or leave its `CUSTOMER_*` out, and delete its key.
3. **Point the endpoint at production**, put its new signing secret there, and start.

Every email carries its deployment's own ID, and a report that names another deployment is answered and ignored, so a late one from staging can't count against production. Resend repeats a report for about a day, then may switch the endpoint off if it keeps failing: check it after any long outage, and replay what it missed.

## Looking

```sh
pnpm support:email-sending                     # everyone: settings, use, bounces, complaints, exceptions
pnpm support:email-sending --workspace <id>    # one workspace
```

- `GET /api/v1/health/email` answers `{ ok, problems }`. It is 503 for a problem that needs someone now, and 200 for `nearly_full`, `held` and `unconfirmed`. Point an uptime monitor at it.
- `GET /api/v1/health/recovery` is 503 in recovery mode and when the ledger doesn't answer or is behind ([recovery.md](recovery.md)).
- `GET /api/v1/health/account-email` is the same for sign-in and team email: 503 when Resend refuses it, its quota is used up, or three in a row failed. Watch it even while this stream is off.
- Processes that run jobs log `email_health` and `mail_health` once a minute, as a warning when something is wrong, and `email_alert` when something happens.

| Problem       | Means                                                                               | Do                                                                                                                                                                 |
| ------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `unverified`  | The safety ledger hasn't confirmed that this is the same database                   | [recovery.md](recovery.md)                                                                                                                                         |
| `paused`      | Stopped for everyone, by support or by itself                                       | Find out why below, then `resume`                                                                                                                                  |
| `refused`     | Resend refuses the key, the sender or the account                                   | Check Resend at once: sign-in email may be affected                                                                                                                |
| `quota`       | The team's quota is used up. Sign-in email is affected too                          | Raise the plan or lower the limits. A quota used up clears at the next UTC day or month. If Resend itself paused the account over quota, it doesn't: write to them |
| `stuck`       | Emails begun over 2 hours ago and not settled                                       | Check that jobs run ([jobs.md](jobs.md))                                                                                                                           |
| `unreported`  | Emails were accepted, and for an hour Resend has reported nothing about any of them | Check the webhook in Resend, and `report_refused` alerts: bounces aren't being seen                                                                                |
| `unconfirmed` | Over the last day, some emails may or may not have been sent                        | Nothing for a few. Many mean Resend isn't answering                                                                                                                |
| `nearly_full` | 80% of this stream's daily or monthly limit                                         | Decide whether to raise it                                                                                                                                         |
| `held`        | One workspace or workflow or more is held                                           | Review it below                                                                                                                                                    |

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

- **A new workflow is no way around it.** Holding a workflow also holds others for the same form, and while any is held the whole workspace has the daily limit of a new one.
- **Nor is a new workspace.** The first email of a workspace whose owner also owns a held one is held instead (`related_workspace`), until support has looked. Only that workspace's emails wait: forms, contacts, tags and the owner's other workspaces go on.

### Starting again

Nothing that was stopped starts by itself. Only support does it, and says what was wrong, as a code:

```sh
--workspace <id> --action release --found <code> [--workflow <id>]
--action resume --found <code>
```

- First look at which form the addresses came from, whether real people typed them, and whether one API key sent them.
- What was counted by then isn't held against anyone again.
- A workspace that was held by itself starts again at the daily limit of a new one.
- `resume` refuses while a recovery isn't finished, while emails from before a restore aren't settled, and while sign-in email isn't getting through on the same Resend team.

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
| `reserve-daily`, `reserve-monthly`                              | Provider | 40, 1,200: sign-in and security       |
| `sign-in-daily`, `sign-in-monthly`                              | Provider | 20, 600: of those, sign-in alone      |
| `notifications-daily`, `notifications-monthly`                  | Provider | 15, 450: the most they use            |
| `daily`, `monthly`, `per-second`                                | Provider | 45, 1,350 and 4, unless configured    |
| `separate-account`                                              | Provider | 0; 1 with an account of its own       |
| `workspace-daily`, `new-workspace-daily`                        | Abuse    | As configured                         |
| `new-workspace-days`                                            | Abuse    | 7                                     |
| `recipient-form`, `recipient-workspace`, `recipient-everywhere` | Abuse    | 1, 2, 3 in 24 hours                   |
| `burst-count`, `burst-minutes`                                  | Abuse    | 30 in 10 minutes, for one form or key |
| `test-person-hourly`, `test-workspace-daily`                    | Abuse    | 5, 20                                 |
| `start-hours`, `finish-hours`                                   | Time     | 12, 23                                |

**When there is no room**, nothing is lost that still matters:

- sign-in email goes anyway, and Resend decides;
- an invitation or address check says at once that it wasn't sent, to try later;
- a team notification waits, for a day at most, and is then recorded as `no_capacity`;
- a confirmation waits while it can still go within `start-hours`, and is otherwise recorded as `email_capacity`. The next room is at midnight UTC, so late in the day it waits and early in the day it doesn't.

**What Resend's refusals mean.** One about an address or a text counts against that email only. One about the key, the domain or the account makes everything wait and raises `refused`. A used-up quota waits for the next period. One Nithly doesn't know is treated as trouble with the account, never as a bad address.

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

Follow [recovery.md](recovery.md). A restored database keeps every server in recovery mode, where nothing is emailed at all. Afterwards this stream stays paused until support resumes it with `--found backup_reconciled`, or `suppressions_reviewed` when the ledger didn't cover everything.

| Risk                                              | Prevented by the software                                                                        | Depends on people                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| A response from before is emailed about twice     | Yes: nothing from before the restore is ever emailed about                                       | –                                                  |
| A lost response is sent again and confirmed twice | No: it is a new response                                                                         | Resuming only after integrations sent theirs again |
| A workflow that was off sends again               | Yes, from the ledger. Without it, all are paused                                                 | –                                                  |
| Late reports and jobs                             | Yes. A report about an unknown email changes nothing, and a job is settled without asking Resend | –                                                  |
| Someone who stopped is emailed again              | Yes, from the ledger. Without it, email stays off until a person has compared the lists          | That comparison, and accepting what can't be known |

`test/email-drill.mjs` rehearses this with real servers, `mongodump` and `mongorestore`, and fails if anyone is emailed twice.

## Rolling back

Releases from before migration `0017` can't be used on its database any more: they answer 503 to everything and send nothing, sign-in email included ([recovery.md](recovery.md#earlier-releases)). Fix forward. When the newer release is back, it goes on by itself.

- **Never run an older release's `support:email-sending` or `support:recovery`** to get it going.
- Migration `0016` also leaves the settings that releases from before recovery mode read as paused, so those send no confirmations. They still delete without the ledger: keep them out with a new database user.

`test/rollback-drill.mjs` tests this with earlier releases themselves.

## Replacing a secret

- **`CUSTOMER_EMAIL_SECRET`**: put the new one first and keep the old one after a comma. Links already sent, and people who stopped, are known by the old one, so **keep it for good**.
- **`CUSTOMER_RESEND_WEBHOOK_SECRET`**: both, separated by a comma, until Resend uses the new one.
- **`CUSTOMER_RESEND_API_KEY`**: replace it and restart.
