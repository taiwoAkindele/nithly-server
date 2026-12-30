# Runbook: retention

How long responses and contacts are kept, and how they are deleted. The two are independent: a contact outlives its responses.

## The periods

Set per workspace under Settings → Workspace → **Privacy**, and per form for accepted responses (the form's privacy settings). Defaults, approved as product defaults on 2026-12-21, not legal periods:

| What                                      | Kept for                                                                      | Removed by                  |
| ----------------------------------------- | ----------------------------------------------------------------------------- | --------------------------- |
| Accepted responses                        | 365 days (workspace or form setting)                                          | The retention sweep         |
| Spam                                      | 30 days (from arrival, or from being marked spam)                             | The retention sweep         |
| Records from the earlier test mode        | 30 days                                                                       | The retention sweep         |
| Contacts                                  | Until deleted, or the workspace's own period without activity (30–3,650 days) | The contacts sweep          |
| Deleted contacts                          | 30 days in Recently deleted                                                   | The contacts sweep          |
| Imported rows                             | 7 days                                                                        | MongoDB TTL                 |
| Marketing opt-outs (a digest)             | Until the person opts in again; no period is set                              | A team member confirming it |
| Duplicate-submission receipts             | 7 days                                                                        | MongoDB TTL                 |
| Audit events                              | 365 days (`AUDIT_RETENTION_DAYS`)                                             | MongoDB TTL                 |
| Finished jobs and attempts                | 90 days after finishing                                                       | MongoDB TTL                 |
| Download codes                            | 60 seconds                                                                    | MongoDB TTL                 |
| Workflow runs, and records of emails sent | 180 days, or with their response                                              | MongoDB TTL                 |
| Stops of confirmation emails (a digest)   | No period is set                                                              | Nothing                     |

Retention starts when the response is received; each response stores its own `retainUntil`, shown as **Kept until**. A changed period applies to responses received afterwards; earlier ones keep their date. Marking a response as spam or as genuine recomputes its date.

## The sweep

`src/modules/retention/retention.service.ts` runs once an hour as a durable job (`retention.sweep`, keyed by the hour, so one server runs it however many there are). Each run:

1. queues the next hour first, so a failed run doesn't end the schedule;
2. erases responses past their date in batches of 500, up to 20 batches, exactly as a person's deletion request does: answers, consent records, history and receipts go; waiting team emails are cancelled; conversions stay counted with `responseDeletedAt`;
3. records one `submissions.expired` audit event per workspace per batch, with the count only and the actor `retention`.

**Restricted responses are held** until the restriction is lifted, whatever their date; the response's page says so. There is no other legal hold in this release.

The sweep runs only where `JOB_RUNNER=on` (the default). A server started with `JOB_RUNNER=off` deletes nothing; when a runner starts again, the current hour's sweep catches up.

## Contacts

`contacts.sweep` (`src/modules/contacts/contact-upkeep.ts`) also runs every hour. It moves contacts past the workspace's period to Recently deleted, where they can still be restored, and removes for good those deleted 30 days ago, with their notes and timelines. Restricted contacts are held. It records one `contacts.expired` audit event per workspace with the count. See [jobs.md](jobs.md).

How long opt-outs are kept is a privacy decision for the owner: deleting one risks writing to someone who asked not to be.

## Checking it

- Recent runs: `jobs` documents with `type: 'retention.sweep'`, and their `job_attempts`. A failed attempt keeps a short reason code only.
- What was erased: `submissions.expired` events in the workspace's audit log.

## Backups

Deleted responses stay in database backups until those backups expire. **The backup retention period and the restore procedure are owner decisions not yet made** ([../legal-responsibilities.md](../legal-responsibilities.md)). Until they are: after restoring a backup, run the sweep before reopening intake, and re-apply any deletion requests completed since the backup was taken (the restored audit log lacks them, so take them from the server's logs: `"event":"audit"` lines with `submission.deleted` or `personal_data.deleted` name the record, without the data).

Also after a restore, before any server starts: run `support:email-sending --action restored`, or confirmation emails may be sent twice ([customer-email.md](customer-email.md#after-restoring-a-backup)).

## Not deleted

Conversions (counts with no personal data). A response's team email delivery records are deleted with it.
