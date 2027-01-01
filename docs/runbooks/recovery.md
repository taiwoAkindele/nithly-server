# Runbook: putting back a backup

A backup put back in place of the database brings back what was taken away since: members who were removed, keys that were revoked, workflows that were off, people who asked to stop getting emails, and everyone who was deleted. So Nithly runs nothing on a restored database until an operator has put that right.

## How it knows

Two things are kept apart from each other:

- **In the database** (`platform_state`): an ID the database got when it was made, and a number that servers raise every 10 seconds.
- **In the safety ledger**, a very small second database on another cluster (`LEDGER_MONGODB_URI`): the same ID, the highest number it was told, and what was decided lately.

The database's number is never below the ledger's, unless the database went back. **Time plays no part.** A server that slept, restarted, was deployed, or was off for a month finds both as it left them, and nothing happens.

| What a server finds                               | Recovery mode begins with |
| ------------------------------------------------- | ------------------------- |
| A number lower than the ledger's, or than its own | `earlier_data`            |
| Another database than the ledger knows            | `other_database`          |
| A decision in the ledger that the database lacks  | `earlier_data`            |
| An operator said so                               | `announced`               |

The third row is for a backup only seconds old, whose number is the same as the ledger's. Each server checks it once, when it starts.

**When the ledger is away as a server starts,** the server goes on if the database says that a server used it in the last 5 minutes: nobody puts back a backup that fast. Otherwise it waits: it answers 503, does nothing, looks again every 10 seconds and goes on by itself. `/health/recovery` then says `unconfirmed`. A server that is already running never stops because the ledger is away.

**Without a ledger** a server still notices when its database is replaced while it runs, but not after a restart. So it starts without one only where the database is on the same machine.

## Recovery mode

Every server, whichever starts or restarts, and however often:

- answers `503` with `Retry-After: 300` to the dashboard, the API, forms and Resend's reports. Forms say that nothing was saved, so nobody thinks they were heard. Integrations and Resend send again later;
- runs no jobs and sends no email of any kind;
- goes on answering health checks, files without data, and the page where people stop a business's emails.

`GET /api/v1/health/recovery` is 503, and the log says `safety_alert` with `recovery_mode`.

## The ledger

It holds what a restore would undo, for `LEDGER_RETENTION_DAYS` (90):

| Kept                                                                                               | As                                                                                |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Every deletion: responses, people, contacts                                                        | The IDs of what was deleted, never whose it was                                   |
| Visitors who had their website analytics deleted (from migration `0018` on)                        | The digest of a random key from their browser, never a visitor or visit reference |
| Marketing opt-outs, and opt-outs lifted again (`LEDGER_OPT_OUTS=on`)                               | A keyed digest of the address, never the address                                  |
| Contacts moved to Recently deleted, or back                                                        | The contact's ID, and when                                                        |
| Members removed or changed, keys revoked, passwords changed, forms, workflows, support's decisions | What was done, to which record, when                                              |
| People who stopped a business's emails, and addresses that bounced, complained or were blocked     | A keyed digest of the address, never the address                                  |
| Support's limits, pauses and holds                                                                 | Their values                                                                      |

- **A deletion is confirmed only once the ledger has it.** It is recorded first, then written to the ledger, and only then done. While the ledger is away the answer is 503 `deletion_pending`: recorded, still there, and finished by itself when the ledger is back.
- **A contact isn't moved to Recently deleted** while the ledger is away. Nothing is recorded either: the person tries again.
- **What takes something away** (a key revoked, a member removed, someone unsubscribed) is written to the ledger just before it is stored, and goes on without it when it is away. If the database is then lost before the ledger is back, the ledger never hears of it. That is why only a restore of a database that was **closed** first gives anyone access back.
- **Everything else** is copied every 10 seconds by servers that run jobs, by reading what changed. What was missed while it was away is copied when it is back.
- **The digests are personal data under a pseudonym.** The keys, `CUSTOMER_EMAIL_SECRET` and `LEDGER_SECRET`, aren't in either database. Whoever has a key and the ledger can test whether a known address is in it. So:
  - only the server's own database user may read it, with `readWrite` on that one database, and the people who run recovery;
  - it is deleted by itself after its period;
  - a request to erase someone doesn't remove their digest from the lists of people not to email. That is what keeps them from being emailed.
- **It must outlast your oldest backup by 14 days.** The server refuses to start otherwise (`BACKUP_MAX_AGE_DAYS`, `LEDGER_RETENTION_DAYS`).
- When it is away, forms, contacts, reports and the dashboard go on. Deletions wait, as above, and a server started meanwhile, which can't check, keeps email from businesses waiting.
- `/health/recovery` says `ledger_unreachable`, `ledger_behind` after 5 minutes, or `deletions_waiting` when somebody's deletion has been waiting for minutes. **Alert on it:** people were told that their deletion will be done.

**Changing `LEDGER_SECRET`:** put the new key first and keep the old one after it, separated by a comma, for `LEDGER_RETENTION_DAYS`. Digests under a key that is gone can't be compared with anyone, and recovery then treats the opt-outs as unknown.

Logs also name each audited change (`"event":"audit"`). They are a second place to look, not what recovery relies on: hosts drop them after days.

## Which backups may be used

Only one from within the ledger's cover. Recovery refuses to finish on any other, because nobody could say who was deleted since.

**Check at every change of the backup settings, and every month,** that nothing is kept longer than `BACKUP_MAX_AGE_DAYS` (35 at most). Atlas keeps monthly snapshots for a year unless you change that, and a snapshot taken by hand keeps its own period.

```bash
atlas backups schedule describe <cluster> -o json > schedule.json
atlas backups snapshots list <cluster> --limit 500 -o json > snapshots.json
atlas backups exports jobs list <cluster> --limit 500 -o json > exports.json
pnpm support:backup-check --schedule schedule.json --snapshots snapshots.json --exports exports.json
```

- It reads those files and nothing else. It never deletes a snapshot: **that is permanent, and the owner's decision.**
- Exit code 0: nothing is kept too long. 1: something is, or it couldn't tell. A file it can't read is never called safe.
- It covers scheduled and manual snapshots, copies in other regions, point-in-time recovery and exports to a bucket. What is in the bucket already, and copies made with `mongodump`, it can't see: delete those by hand within the same period.
- The names of Atlas's fields come from its documentation. Compare the first real report with what Atlas shows.

## Putting back a backup

**Use the newest release that ever ran on this database,** for the servers and for the commands, also if you had rolled back. Only it knows everything that is in the ledger ([why](#earlier-releases)).

Commands are run from an operator's machine with the deployment's own variables. Without `--apply` each only says what it would do. Below, `…` is `--operator <you> --reference <ticket> --apply --confirm <database>`.

1. **Announce it**, if the old database still answers: `pnpm support:recovery --action begin …`. Everything stops, in the database and in the ledger.
2. **Stop the servers, wait two minutes, and close it:** `--action close …`. This copies the last of the old database to the ledger and writes down that it is all there. It refuses if the ledger doesn't answer, if anything may still be under way, or if the database was already replaced. **Without it the restore still works, but nobody keeps their access** (below).
3. **Restore into an empty database.** Collections made after the backup mustn't survive beside it. On Atlas, restore to the same cluster, or to a new one and change `MONGODB_URI`.
4. **Leave the ledger alone.** Never restore it with the database.
5. **Start the servers.** They go into recovery mode by themselves if you skipped step 1.
6. **Look:** `pnpm support:recovery`. `complete: true` means that the old database was closed, so the ledger has everything since the backup. Nothing else gives it, however recent the ledger is. If you know that the old database was in use after `closedAt`, add `--incident-at <time>`.
7. **Put it right:** `--action reconcile …`. It can be run again. It repeats every deletion and opt-out by itself, and says how many.
8. **Do what only people can do**, listed under `toDoAgain` for each workspace: restrict records again, archive websites again. Owners turn on again the workflows listed as turned off, once they have looked at them: the backup may hold an earlier version. This includes any changed up to 2 minutes before the backup.
9. **Start again:** `--action finish …`. Everyone signs in again. `/health/recovery` is 200 within 10 seconds. It refuses until a person has seen to deletions that nothing here can repeat; then add `--deletions-handled`, which is recorded with your name:
   - **The old database wasn't closed.** Somebody may have asked for a deletion while the ledger was away, and the database was lost before it came back. They were told that it was recorded and not finished. The servers' logs from the hours before the failure name each one: `deletion_waiting`, with `workspaceId`, `resourceType` and `resourceId`. Delete each again in that workspace, or tell its owner to. Look before the host drops the logs.
   - **Deletions of website analytics from before migration `0018`** aren't in the ledger. If visits were ever counted and the backup is older than that, they come back until they expire, and only the visitor's own browser could ask again.
   - **`unrepeated` isn't 0.** Those are from before migration `0017`, and the ledger has only their time. Repeat them from the businesses' own requests.
10. **Check each owner,** if `complete` was false: see [Checking an owner](#checking-an-owner).
11. **Let integrations send again** what they sent since the backup. They can't tell by themselves: their old responses are gone.
12. **Email from businesses stays paused.** Once step 11 is done and the report of `support:email-sending` shows `waitingFromBeforeRestore` 0, resume it: `support:email-sending --action resume --found backup_reconciled …`.

**Before counting visits again:** keep `VISIT_ANALYTICS=off` until page addresses that were cleaned since the backup are cleaned again ([analytics-paths.md](analytics-paths.md#after-a-backup-was-put-back)). Reconcile doesn't know of them. They are in the support tickets.

### What reconcile does

It only takes away. It never gives anyone access.

| With `complete: true`, what was decided since the backup                                                   | With `complete: false`: nothing the backup says is believed                                                   |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Deleted responses, people and contacts are deleted again, by ID                                            | The same: a deletion is in the ledger before it is confirmed                                                  |
| People who unsubscribed are unsubscribed again, and nobody else counts as subscribed until they agree anew | The same, except that who unsubscribed is only partly known                                                   |
| Removed members are removed; lowered access is lowered                                                     | Everyone but owners is removed, and is invited again. **Owners can't sign in until support has checked them** |
| Revoked keys are revoked                                                                                   | Every key is revoked, and made again                                                                          |
| Passwords changed since stop working                                                                       | Every password stops working: people prove their address with a reset                                         |
| Workflows changed in any way are off, and forms closed or archived are closed                              | Every workflow is paused                                                                                      |
| Workspaces suspended are suspended                                                                         | The same, as far as the ledger knows                                                                          |
| Stops, bounces, blocks, holds and limits are put back                                                      | The same, and email stays off until a person has compared the lists                                           |

In both cases every session ends, and nothing from before the restore is ever emailed about again.

- **By ID only.** IDs are never used twice, so whatever a person sent or a business added after a deletion is left alone, even for the same address.
- **An opt-out for an address that isn't in the backup** is kept as its digest. If that person is added again, they are unsubscribed.
- **Marketing consent never comes back with a backup,** complete or not. Earlier consent stays on record as evidence and doesn't count. The person agrees again on a form, or the business records that they did. Consent that arrives through an API key in the first 7 days doesn't count either: the integration may be sending again what it sent before.
- **A request sent again** by an integration for a deleted response is recognised, and doesn't bring it back.
- **Withdrawn permissions** follow the rows on access: with a complete ledger they are withdrawn again; without one, everyone but owners loses access.

### When it isn't complete

`missing` says why: `no_ledger`, `backup_unknown`, `backup_before_ledger`, `backup_too_old` or `not_closed`.

- With the first four, **`finish` refuses**: put back a newer backup, from within the ledger's cover. Only after `not_closed` can the backup be used, on the terms of the right-hand column.
- **After any unplanned failure it is `not_closed`,** even if the ledger was seconds behind. A key revoked in the last moments, while the ledger didn't answer, would leave no trace, so nothing the backup says about access is believed.
- **Who asked to stop can't be known**, and nothing can bring that back. Before `--action resume --found suppressions_reviewed`, compare with the suppression list in Resend, where bounces and complaints are, and block what people told support. Then each workspace waits until support has talked to it: `--workspace <id> --action checked`.
- If this isn't acceptable for a business, keep it on `disallow`.

### Checking an owner

After a recovery that wasn't complete, an owner who signs in is told to contact support. A new password doesn't help them: whoever is in their mailbox could set one.

1. `pnpm support:recovery` lists them under `ownersToVerify`, by account ID. Find the workspace and the person behind each.
2. **Reach them in a way you knew before the failure,** and not by email alone: the phone number they gave when they joined, or a call where someone who knows them is present. Never use a number or an address that arrives with the request.
3. Ask for two things only they would know, such as when the workspace was made and who was in the team.
4. `--action verify-owner --account <account ID> …`. It is recorded with your name. They can sign in at once, set a password, and invite their team.
5. If you can't be sure, leave the account held. Its forms go on, and the responses are kept.

## When nothing was restored

| What happened                                                   | Do                                                                                                                                                                                                                                 |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| You announced a restore and didn't do it                        | `--action not-restored …`. It refuses if the database did go back                                                                                                                                                                  |
| `LEDGER_MONGODB_URI` names another deployment's ledger          | Correct it, restart, then `--action not-restored …`. The other ledger isn't touched                                                                                                                                                |
| The ledger was lost or emptied (`safety_alert`, `ledger_empty`) | Forms go on; deletions and email from businesses wait. Make an empty ledger, then `--action rebind …` within a day. It covers only what comes after, so **a backup from before it can't be used any more**: take a new one at once |
| A new environment is made from a copy of another                | Give it a ledger of its own. It starts in recovery mode if it is given the old one                                                                                                                                                 |

## Earlier releases

A server from before migration `0017` deletes without the ledger, forgets opt-outs in a restore, and records campaign links without consent. So it can't run on a database that a newer one has used:

- The migration leaves a permanent mark that those releases read as "recovery mode". They answer 503, run nothing and send nothing.
- From that migration on, a server also compares its own number with `minimumRelease` in the database, and doesn't start when it is lower (`reason: release_too_old`).
- **Never remove either by hand** to get an earlier release going.
- Releases from before recovery mode existed don't know the mark. When you deploy the release with `0017`, give it a new database user and delete the old one, so those can't connect at all.

To go back, choose a release that is new enough, or fix forward.

**A release that runs isn't always one that can recover.** The release before migration `0018` runs on this database, but doesn't know deletions of website analytics. It would pass over them, and call the recovery done. So:

- Before the first such deletion is written, the ledger gets a mark (`recoveryLevel`). It also moves its own beginning (`coveredFrom`) to the year 9999, and keeps the real one in `coversFrom`. **Leave both as they are.**
- The earlier release then answers `backup_before_ledger` for every backup, and can't `finish`, with `--deletions-handled` or without. Nithly stays closed, and nothing is lost. Releases from this one on read the mark itself: when it is higher than they know, `reconcile` and `finish` refuse before they change anything, and say to deploy the newest release.
- **Go forward:** deploy the newest release, and go on at step 6 with its commands.
- **If `reconcile` was already run with the earlier release,** it took all access away, as for a backup without a ledger. Put the same backup back first (step 3), and then use the newest release.
- **While you are rolled back,** don't change `LEDGER_RETENTION_DAYS`.

## Rehearsing

`test/email-drill.mjs` does this with real servers, `mongodump` and `mongorestore`, on this machine: once unplanned, and once planned and closed. **Do it once on the real database service**, with synthetic data, before production, and again after a change of database plan. Note how old the newest backup is: that is how much work businesses lose.
