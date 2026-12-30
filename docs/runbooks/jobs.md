# Runbook: background jobs

Team emails, contacts, imports, retention and their upkeep run as durable jobs in MongoDB (`jobs`, `job_attempts`). Any server started with `JOB_RUNNER=on` runs them. There is no separate queue service.

## The jobs

| Type                 | Does                                                                                                                                                             | Queued by                                                       |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `submission.notify`  | Team email about a response                                                                                                                                      | An accepted response                                            |
| `contacts.sync`      | Makes a contact match one response                                                                                                                               | A response accepted, reviewed, corrected, restricted or changed |
| `contacts.sweep`     | Hourly: removes contacts deleted 30 days ago, applies contact retention, retries failed syncs, finds responses whose contact was never made, frees stuck imports | Itself, by the hour                                             |
| `contacts.backfill`  | Makes contacts from a workspace's earlier responses                                                                                                              | Migration 0009, once per workspace                              |
| `contacts.history`   | Marks a workspace's earlier conversions and timeline entries as from new or existing contacts; what can't be known stays unknown                                 | Migration 0011, once per workspace, 15 minutes after it runs    |
| `contacts.unassign`  | Clears the owner on contacts of someone who left                                                                                                                 | Removing a member                                               |
| `contacts.import`    | Runs a started import                                                                                                                                            | Starting an import                                              |
| `contacts.untag`     | Takes a deleted tag off contacts                                                                                                                                 | Deleting a tag                                                  |
| `campaigns.unassign` | Clears the owner on campaigns of someone who left                                                                                                                | Removing a member                                               |
| `retention.sweep`    | Hourly: erases expired responses                                                                                                                                 | Itself, by the hour                                             |

## Guarantees

- A job is saved in the same transaction as what caused it, under a unique key. It exists exactly when the change does, once.
- Each running job holds a lease, renewed while it works. If a server stops, another takes the job over when the lease expires, and the stopped one can no longer record a result.
- Delivery is at least once, so every job is safe to run again.
- A failure waits longer after each attempt, up to the type's limit, then ends as `failed`. `contacts.sync` starts at 10 seconds, doubles to an hour, and tries 12 times.

## Watching

Every process that runs jobs logs one line a minute, `event: job_health`:

| Field              | Meaning                                                    |
| ------------------ | ---------------------------------------------------------- |
| `due`              | Jobs ready to run now                                      |
| `oldestDueSeconds` | How long the oldest of them has waited                     |
| `running`          | Jobs in progress                                           |
| `abandoned`        | Running with an expired lease: a server stopped            |
| `failedLastDay`    | Ended as failed in 24 hours. `failedTypes` names the types |

The line is a **warning** when a job is more than 5 minutes late, abandoned or failed. Alert on:

1. any `job_health` line at `warn` that repeats for 10 minutes;
2. no `job_health` line for 5 minutes: no process is running jobs;
3. any `job_health_failed`.

No monitoring provider is connected yet. Choosing one, and who is alerted, is an owner decision that must be made before production.

## Looking and recovering

```sh
pnpm support:jobs                                                         # read-only: the state by type
pnpm support:jobs --retry-failed contacts.sync                            # dry run: how many would run again
pnpm support:jobs --retry-failed contacts.sync --apply --confirm <database>
```

Fix the cause first: each attempt's reason code is in `job_attempts`. Failed contact syncs are also retried every hour by themselves.

## New contact counts say they are still being prepared

A campaign shows that until its workspace's `contacts.history` job has succeeded. The job works in batches and records each one, so it can stop, resume and repeat. If it ended as `failed`, fix the cause and run `pnpm support:jobs --retry-failed contacts.history`. Other numbers are unaffected.

## Falling behind

Raise `JOB_CONCURRENCY` (jobs at once in one process, 4 by default), or run another process with `JOB_RUNNER=on`. Both are safe: jobs are claimed one at a time. Measured throughput is in [../performance.md](../performance.md).
