# Runbook: background jobs

Team emails, contacts, imports, retention and their upkeep run as durable jobs in MongoDB (`jobs`, `job_attempts`). Any server started with `JOB_RUNNER=on` runs them. There is no separate queue service.

## The jobs

| Type                                                 | Does                                                                                                                                                             | Queued by                                                       |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `submission.notify`                                  | Team email about a response                                                                                                                                      | An accepted response                                            |
| `contacts.sync`                                      | Makes a contact match one response                                                                                                                               | A response accepted, reviewed, corrected, restricted or changed |
| `contacts.sweep`                                     | Hourly: removes contacts deleted 30 days ago, applies contact retention, retries failed syncs, finds responses whose contact was never made, frees stuck imports | Itself, by the hour                                             |
| `contacts.backfill`                                  | Makes contacts from a workspace's earlier responses                                                                                                              | Migration 0009, once per workspace                              |
| `contacts.history`                                   | Marks a workspace's earlier conversions and timeline entries as from new or existing contacts; what can't be known stays unknown                                 | Migration 0011, once per workspace, 15 minutes after it runs    |
| `contacts.unassign`                                  | Clears the owner on contacts of someone who left                                                                                                                 | Removing a member                                               |
| `contacts.import`                                    | Runs a started import                                                                                                                                            | Starting an import                                              |
| `contacts.untag`                                     | Takes a deleted tag off contacts                                                                                                                                 | Deleting a tag                                                  |
| `campaigns.unassign`                                 | Clears the owner on campaigns of someone who left                                                                                                                | Removing a member                                               |
| `retention.sweep`                                    | Hourly: erases expired responses                                                                                                                                 | Itself, by the hour                                             |
| `conversions.visits`                                 | Hourly: carries over to visits the spam reviews made by servers from before responses were linked to visits                                                      | Itself, by the hour                                             |
| `automation.follow`                                  | Starts, stops or carries on the workflows of one response                                                                                                        | A response accepted, reviewed, corrected, restricted or changed |
| `automation.add_tags`, `automation.confirm_by_email` | One action of one run                                                                                                                                            | Starting a run                                                  |
| `automation.halt`                                    | Stops what a workflow hasn't begun                                                                                                                               | Pausing or archiving it                                         |
| `automation.email_confirmed`                         | Tells a run that its email had gone after all                                                                                                                    | A provider report                                               |
| `automation.sweep`                                   | Hourly: finds responses no workflow followed, settles stuck runs, removes runs whose response is gone                                                            | Itself, by the hour                                             |

## Guarantees

- A job is saved in the same transaction as what caused it, under a unique key. It exists exactly when the change does, once.
- Each running job holds a lease, renewed while it works. If a server stops, another takes the job over when the lease expires, and the stopped one can no longer record a result.
- A job that says nothing of its progress for 15 minutes is given up by its server, with the reason `no_progress`, and retried like any failure. A hung job can't hold its place for ever.
- Delivery is at least once, so every job is safe to run again.
- A failure waits longer after each attempt, up to the type's limit, then ends as `failed`. `contacts.sync` starts at 10 seconds, doubles to an hour, and tries 12 times.

## Watching

Emails that wait for room, a pause or the provider are `scheduled`, not late, and don't raise a warning. Email has its own checks: [customer-email.md](customer-email.md#looking).

Every process that runs jobs logs one line a minute, `event: job_health`:

| Field                   | Meaning                                                                 |
| ----------------------- | ----------------------------------------------------------------------- |
| `due`                   | Jobs ready to run now                                                   |
| `oldestDueSeconds`      | How long the oldest of them has waited                                  |
| `running`               | Jobs in progress                                                        |
| `scheduled`, `retrying` | Waiting for a later time; waiting after a failed attempt                |
| `stalled`               | Running for 20 minutes without progress: the server running it is stuck |
| `completedLastDay`      | Finished in 24 hours                                                    |
| `abandoned`             | Running with an expired lease: a server stopped                         |
| `failedLastDay`         | Ended as failed in 24 hours. `failedTypes` names the types              |

Long jobs also log `event: job_progress` with how many they have done, and of how many where that is known. The `job_health` line is a **warning** when a job is more than 5 minutes late, stalled, abandoned or failed.

**From outside:** `GET /api/v1/health/jobs` needs no sign-in and answers `{ ok, problems }`, where `problems` lists `late`, `stalled`, `abandoned`, `failed` or `unknown` and nothing else. It is 503 when work isn't being done, and 200 with `failed` when some jobs ended as failed but the rest run. An uptime monitor can watch it. Don't use it to decide whether an instance gets traffic: that is `/health/ready`.

Alert on:

1. any `job_health` line at `warn` that repeats for 10 minutes;
2. no `job_health` line for 5 minutes: no process is running jobs;
3. any `job_health_failed`.

## Monitoring

What Nithly gives, and what it needs from outside. Nothing here needs a paid service to begin with.

| Watch                                                                 | From Nithly                                                      | Set up outside                |
| --------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------- |
| Running, and able to serve                                            | `/health/live`, `/health/ready`                                  | An uptime monitor             |
| Late, stuck and failed jobs                                           | `/health/jobs`; `job_health`                                     | The same monitor; a log alert |
| Sign-in and team email                                                | `/health/account-email`; `mail_health`, `mail_failed`            | The same monitor              |
| Email from businesses: stops, quota, unreported, unconfirmed          | `/health/email`; `email_health`                                  | The same monitor              |
| Visits being taken in                                                 | `/health/analytics`; `analytics_busy`, `analytics_limit_reached` | The same monitor              |
| A restored backup, and the safety ledger ([recovery.md](recovery.md)) | `/health/recovery`; `safety_alert`                               | The same monitor              |
| A stop, a bounce or complaint pattern, a refused webhook              | `email_alert`                                                    | A log alert on every one      |

- **An uptime monitor** that checks an address and sends an email is enough, and several have free plans. It must send its alerts **some other way than Nithly's Resend account**, since that may be what failed.
- **Log alerts** depend on where the server runs. If the host can't alert on a log line, send logs to a service that can. Logs hold identifiers and codes, no personal data.
- Resend's own dashboard shows its quota, and bounce and complaint rates, for the whole account. Google Postmaster Tools shows what Gmail thinks of the sending domain. Both are free and need the owner's access.

No monitoring provider is connected yet. Choosing one, and who is alerted, is an owner decision that must be made before production.

## Looking and recovering

```sh
pnpm support:jobs                                                         # read-only: the state by type
pnpm support:jobs --details [--type contacts.sync]                         # read-only: what is running, how far, and why work failed
pnpm support:jobs --retry-failed contacts.sync                            # dry run: how many would run again
pnpm support:jobs --retry-failed contacts.sync --apply --confirm <database>
```

Add `--job <job ID>` to run one failed job again. Every job is safe to repeat.

Fix the cause first: `--details` shows each failure's reason code, never a payload, an address or an error's text. Failed contact syncs are also retried every hour by themselves.

## New contact counts say they are still being prepared

A campaign shows that until its workspace's `contacts.history` job has succeeded. The job works in batches and records each one, so it can stop, resume and repeat. If it ended as `failed`, fix the cause and run `pnpm support:jobs --retry-failed contacts.history`. Other numbers are unaffected.

## Conversion rates say they are still being updated

An older server is, or was, reviewing responses. `conversions.visits` clears it within the hour once no older server runs. If it stays, look at that job as above. The rate for responses an older server _took_ isn't worked out later: it starts after them.

## Falling behind

Raise `JOB_CONCURRENCY` (jobs at once in one process, 4 by default), or run another process with `JOB_RUNNER=on`. Both are safe: jobs are claimed one at a time. Measured throughput is in [../performance.md](../performance.md).
