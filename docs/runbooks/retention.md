# Runbook: retention

How long responses are kept, and how they are deleted.

## The periods

Set per workspace under Settings → Workspace → **Privacy**, and per form for accepted responses (the form's privacy settings). Defaults, approved as product defaults on 2026-12-21, not legal periods:

| What                          | Kept for                                          | Removed by          |
| ----------------------------- | ------------------------------------------------- | ------------------- |
| Accepted responses            | 365 days (workspace or form setting)              | The retention sweep |
| Spam                          | 30 days (from arrival, or from being marked spam) | The retention sweep |
| Test responses                | 30 days                                           | The retention sweep |
| Duplicate-submission receipts | 7 days                                            | MongoDB TTL         |
| Audit events                  | 365 days (`AUDIT_RETENTION_DAYS`)                 | MongoDB TTL         |
| Finished jobs and attempts    | 90 days after finishing                           | MongoDB TTL         |
| Download codes                | 60 seconds                                        | MongoDB TTL         |

Retention starts when the response is received; each response stores its own `retainUntil`, shown as **Kept until**. A changed period applies to responses received afterwards; earlier ones keep their date. Marking a response as spam or as genuine recomputes its date.

## The sweep

`src/modules/retention/retention.service.ts` runs once an hour as a durable job (`retention.sweep`, keyed by the hour, so one server runs it however many there are). Each run:

1. queues the next hour first, so a failed run doesn't end the schedule;
2. erases responses past their date in batches of 500, up to 20 batches, exactly as a person's deletion request does: answers, consent records, history and receipts go; waiting team emails are cancelled; conversions stay counted with `responseDeletedAt`;
3. records one `submissions.expired` audit event per workspace per batch, with the count only and the actor `retention`.

**Restricted responses are held** until the restriction is lifted, whatever their date; the response's page says so. There is no other legal hold in this release.

The sweep runs only where `JOB_RUNNER=on` (the default). A server started with `JOB_RUNNER=off` deletes nothing; when a runner starts again, the current hour's sweep catches up.

## Checking it

- Recent runs: `jobs` documents with `type: 'retention.sweep'`, and their `job_attempts`. A failed attempt keeps a short reason code only.
- What was erased: `submissions.expired` events in the workspace's audit log.

## Backups

Deleted responses stay in database backups until those backups expire. **The backup retention period and the restore procedure are owner decisions not yet made** ([../legal-responsibilities.md](../legal-responsibilities.md)). Until they are: after restoring a backup, run the sweep before reopening intake, and re-apply any deletion requests completed since the backup was taken (from the audit log: `submission.deleted` and `personal_data.deleted` events record what was deleted and when, without the data).

## Not deleted

Conversions (counts with no personal data). Team email delivery records (`notification_deliveries`: the recipient's user ID, status and the response's ID, no respondent data) are not removed when a response is; see the step 9 report.
