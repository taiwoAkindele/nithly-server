# Migrations

Schema changes, indexes and controlled data changes are migrations in `src/migrations/`. They are recorded in `schema_migrations` and applied in order, each one once.

## What happens at startup

Every server process runs these steps in order:

1. Validate the configuration.
2. Connect to the database.
3. Review the database user's privileges. This only warns.
4. Take the migration lock (`schema_migrations_lock`): a lease of 60 seconds, renewed while migrations run.
5. Apply each pending migration that isn't destructive, recording it as `running`, then `applied` or `failed`.
6. Release the lock and report ready.
7. Serve requests and run jobs.

Processes that start together take turns. One applies the migrations, and the others wait for up to 10 minutes, find nothing left to do, and start. Nothing is applied twice, and nothing is applied concurrently.

A destructive migration is never applied at startup. When one is pending, startup logs `migrations_need_operator` with its ID, and carries on.

## Commands

All of these run from the server image or a checkout, using the target's configuration. They start no HTTP server and no jobs, and they send no email.

```sh
pnpm db:status                                    # read-only: applied, pending, failed, newer, lock
pnpm db:migrate                                   # dry run: what would be applied, and what each changes
pnpm db:migrate --apply --confirm <database>      # apply pending ordinary migrations now
pnpm db:migrate --destructive                     # dry run including destructive migrations
pnpm db:migrate --destructive --apply --confirm <database>
```

`--confirm` must be followed by the database name the tool prints in its banner. Otherwise it refuses with exit code 2 and changes nothing.

## When startup fails

The process exits with code 1 and one log line, `event: startup_failed`, whose `reason` says what to do:

| `reason`                 | Meaning                                                                                          | What to do                                                                                                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `migration_failed`       | The migration named in `migration` threw. Its record is `failed`, with the error class and code. | Read `pnpm db:status`, fix the cause (data, privileges or a bug fixed in a new version), and start again. The migration runs again, which is why each must be safe to rerun. |
| `migration_lock_timeout` | Another process held the lock for more than 10 minutes.                                          | Find that process. A lease expires 60 seconds after its holder stops renewing it, so a crashed holder frees the lock on its own.                                             |
| `migration_lock_lost`    | This process lost its lease mid-run, for example after a long pause.                             | Start again. The interrupted migration reruns.                                                                                                                               |
| `migrations_invalid`     | The list in the code is out of order or malformed.                                               | Fix it in the code. This is a build defect.                                                                                                                                  |
| `database_unauthorized`  | The user lacks a privilege, such as creating indexes.                                            | Grant index management on its own database, or apply migrations ahead with a migration user ([deployment.md](../deployment.md#database-users)).                              |

While a process isn't ready, the previous version keeps serving. Releases never remove what that version needs.

Maintenance tools refuse to run on a database with pending ordinary migrations (`schema_behind`), so a tool never works against a schema it doesn't expect. Start the application, or run `pnpm db:migrate --apply --confirm <database>`, first.

## Writing a migration

- **Naming.** Add `src/migrations/NNNN-what-it-does.ts`, then list it in `src/migrations/index.ts`, after the last one. Never rename or reorder a released migration.
- **Safe to rerun.** Check before changing, for example by creating an index only if it's missing. Work in batches with a filter that skips records already done, so an interrupted run resumes.
- **A plan for dry runs.** Give it a `plan` that describes, read-only, what it would change.
- **Expand, then contract.** Add fields and indexes first, backfill them, use them in the next release, and remove old ones only later.
- **Removals are destructive.** Mark a migration that removes or irreversibly changes data `destructive: true`, and apply it by hand:
  1. Take a backup.
  2. Confirm no older version is running.
  3. Run a dry run.
  4. Run `pnpm db:migrate --destructive --apply --confirm <database>`, with the owner's approval.
- **Tests.** Add a test in `test/migrations.test.mjs` or the owning module's test, covering both a rerun and the result.

## Existing databases

`0001-baseline-indexes` records the indexes every collection had when migrations were introduced. On a database that already has them, it changes nothing and is just recorded. A new database starts empty and is built by the same migrations.
