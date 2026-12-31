# Runbook: putting back a backup

A backup put back in place of the database brings back what was taken away since: members who were removed, keys that were revoked, workflows that were off, people who asked to stop getting emails. So Nithly runs nothing on a restored database until an operator has put that right.

## How it knows

Two things are kept apart from each other:

- **In the database** (`platform_state`): an ID the database got when it was made, and a number that servers raise every 10 seconds.
- **In the safety ledger**, a very small second database on another cluster (`LEDGER_MONGODB_URI`): the same ID, the highest number it was told, and what was decided lately.

The database's number is never below the ledger's, unless the database went back. **Time plays no part.** A server that slept, restarted, was deployed, or was off for a month finds both as it left them, and nothing happens.

| What a server finds                               | Recovery mode begins with |
| ------------------------------------------------- | ------------------------- |
| A number lower than the ledger's, or than its own | `earlier_data`            |
| Another database than the ledger knows            | `other_database`          |
| An operator said so                               | `announced`               |

**What it can miss:** a backup less than about 20 seconds old, put back with every server stopped. Nothing of note can have been lost then, except what was decided in those seconds.

**Without a ledger** a server still notices when its database is replaced while it runs, but not after a restart. Email from businesses through Resend can't be set up without one.

## Recovery mode

Every server, whichever starts or restarts, and however often:

- answers `503` with `Retry-After: 300` to the dashboard, the API, forms and Resend's reports. Forms say that nothing was saved, so nobody thinks they were heard. Integrations and Resend send again later;
- runs no jobs and sends no email of any kind;
- goes on answering health checks, files without data, and the page where people stop a business's emails.

`GET /api/v1/health/recovery` is 503, and the log says `safety_alert` with `recovery_mode`.

## The ledger

It holds what a restore would undo, for `LEDGER_RETENTION_DAYS` (90):

| Kept                                                                                                         | As                                               |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| Members removed or changed, keys revoked, passwords changed, forms, workflows, erasures, support's decisions | What was done, to which record, when             |
| People who stopped a business's emails, and addresses that bounced, complained or were blocked               | A keyed digest of the address, never the address |
| Support's limits, pauses and holds                                                                           | Their values                                     |

- It is copied every 10 seconds by servers that run jobs, by reading what changed. What was missed while it was away is copied when it is back.
- **The digests are personal data under a pseudonym.** The key, `CUSTOMER_EMAIL_SECRET`, isn't in either database. Whoever has the key and the ledger can test whether a known address is in it. So:
  - only the server's own database user may read it, with `readWrite` on that one database, and the people who run recovery;
  - it is deleted by itself after its period;
  - a request to erase someone doesn't remove their digest from the lists of people not to email. That is what keeps them from being emailed.
- **Keep the ledger's retention at least as long as your oldest backup.**
- When it is away, everything goes on. Only a server started meanwhile, which can't check, keeps email from businesses waiting. `/health/recovery` says `ledger_unreachable`, or `ledger_behind` after 5 minutes.

Logs also name each audited change (`"event":"audit"`). They are a second place to look, not what recovery relies on: hosts drop them after days.

## Putting back a backup

Commands are run from an operator's machine with the deployment's own variables. Without `--apply` each only says what it would do. Below, `…` is `--operator <you> --reference <ticket> --apply --confirm <database>`.

1. **Announce it**, if the old database still answers: `pnpm support:recovery --action begin …`. Everything stops, in the database and in the ledger.
2. **Stop the servers.** Not required for safety, but nothing then changes under you.
3. **Restore into an empty database.** Collections made after the backup mustn't survive beside it. On Atlas, restore to the same cluster, or to a new one and change `MONGODB_URI`.
4. **Leave the ledger alone.** Never restore it with the database.
5. **Start the servers.** They go into recovery mode by themselves if you skipped step 1.
6. **Look:** `pnpm support:recovery`. `complete: true` means that the ledger covers everything since the backup. If you know that the old database was in use after `lastSeen`, add `--incident-at <time>`.
7. **Put it right:** `--action reconcile …`. It can be run again.
8. **Do what only people can do**, listed under `toDoAgain` for each workspace: erase again what was erased, withdraw consents again, archive websites again. Owners turn on again the workflows listed as turned off, once they have looked at them: the backup may hold an earlier version. This includes any changed up to 2 minutes before the backup.
9. **Start again:** `--action finish …`. Everyone signs in again. `/health/recovery` is 200 within 10 seconds.
10. **Let integrations send again** what they sent since the backup. They can't tell by themselves: their old responses are gone.
11. **Email from businesses stays paused.** Once step 10 is done and the report of `support:email-sending` shows `waitingFromBeforeRestore` 0, resume it: `support:email-sending --action resume --found backup_reconciled …`.

### What reconcile does

It only takes away. It never gives anyone access.

| With `complete: true`, what was decided since the backup                      | With `complete: false`: nothing the backup says is believed           |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Removed members are removed; lowered access is lowered                        | Everyone but owners is removed, and is invited again                  |
| Revoked keys are revoked                                                      | Every key is revoked, and made again                                  |
| Passwords changed since stop working                                          | Every password stops working: people prove their address with a reset |
| Workflows changed in any way are off, and forms closed or archived are closed | Every workflow is paused                                              |
| Workspaces suspended are suspended                                            | The same, as far as the ledger knows                                  |
| Stops, bounces, blocks, holds and limits are put back                         | The same, and email stays off until a person has compared the lists   |

In both cases every session ends, and nothing from before the restore is ever emailed about again.

### When it isn't complete

`missing` says why: `no_ledger`, `backup_unknown`, `backup_before_ledger`, `backup_too_old` or `ledger_behind`.

- **Who owns a workspace** may itself be out of date. Ask each owner to prove it as for a new support request, before their team is invited again.
- **Who asked to stop can't be known**, and nothing can bring that back. Before `--action resume --found suppressions_reviewed`, compare with the suppression list in Resend, where bounces and complaints are, and block what people told support. Then each workspace waits until support has talked to it: `--workspace <id> --action checked`.
- If this isn't acceptable for a business, keep it on `disallow`.

## When nothing was restored

| What happened                                                   | Do                                                                                                                                                                                           |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| You announced a restore and didn't do it                        | `--action not-restored …`. It refuses if the database did go back                                                                                                                            |
| `LEDGER_MONGODB_URI` names another deployment's ledger          | Correct it, restart, then `--action not-restored …`. The other ledger isn't touched                                                                                                          |
| The ledger was lost or emptied (`safety_alert`, `ledger_empty`) | The product goes on; email from businesses waits. Make an empty ledger, then `--action rebind …`. It covers only what comes after, so a backup from before it can't be reconciled completely |
| A new environment is made from a copy of another                | Give it a ledger of its own. It starts in recovery mode if it is given the old one                                                                                                           |

## Rehearsing

`test/email-drill.mjs` does steps 5 to 11 with real servers, `mongodump` and `mongorestore`, on this machine. **Do it once on the real database service**, with synthetic data, before production, and again after a change of database plan. Note how old the newest backup is: that is how much work businesses lose.
