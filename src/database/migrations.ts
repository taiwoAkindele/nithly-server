import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ClientSession, Db } from 'mongodb';
import { describeError, type Logger } from '../platform/logging/logger.js';
import { duplicateKey } from './database.js';

/**
 * Schema changes, indexes and controlled data changes, applied in order and recorded once.
 *
 * Every process applies pending migrations before it serves requests or runs jobs. Several
 * processes starting together take turns through a leased lock, so each migration runs once.
 * A migration that fails is recorded and stops startup; the next start runs it again, so every
 * migration must be safe to rerun (idempotent, resumable in batches).
 *
 * Rolling deployments: the previous version must keep working after a migration, so a change is
 * made in steps (add, then backfill, then use). Removing anything (fields, indexes, collections)
 * is a separate migration marked `destructive`, which never runs at startup: an operator applies
 * it with `pnpm db:migrate --destructive --apply --confirm <database>` after a backup, once no
 * older version is running. A version that finds migrations newer than itself ignores them.
 */
export type MigrationContext = {
  db: Db;
  transaction: <T>(operation: (session: ClientSession) => Promise<T>) => Promise<T>;
  logger: Logger;
};

export type Migration = {
  /** `NNNN-what-it-does`, in order. Never renamed or reordered once released. */
  id: string;
  description: string;
  /** Removes or irreversibly changes data. Never applied automatically. */
  destructive?: true;
  /** What `apply` would change, read-only, for dry runs. */
  plan?: (context: MigrationContext) => Promise<string[]>;
  /** Safe to run again after a failure or an interrupted run. */
  apply: (context: MigrationContext) => Promise<void>;
};

export type MigrationRecord = {
  _id: string;
  description: string;
  destructive: boolean;
  status: 'running' | 'applied' | 'failed';
  attempts: number;
  startedAt: Date;
  finishedAt?: Date;
  durationMs?: number;
  /** Which run applied it (a random identifier per process). */
  runId: string;
  failure?: { errorClass?: string; errorCode?: string | number };
};

type Lock = { _id: 'migrations'; owner: string; acquiredAt: Date; expiresAt: Date };

export const migrationCollections = {
  history: 'schema_migrations',
  lock: 'schema_migrations_lock',
} as const;

/** Migration problems, each with a reason code for startup diagnostics. */
export class MigrationError extends Error {
  constructor(
    readonly reason:
      | 'migration_failed'
      | 'migration_lock_timeout'
      | 'migration_lock_lost'
      | 'schema_behind'
      | 'migrations_invalid',
    message: string,
    readonly migration?: string,
    readonly pending: readonly string[] = [],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'MigrationError';
  }
}

const idPattern = /^\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The list is in order, with unique, well-formed identifiers. */
export const checkMigrations = (migrations: readonly Migration[]) => {
  migrations.forEach((migration, index) => {
    const previous = migrations[index - 1];
    if (!idPattern.test(migration.id) || (previous && previous.id >= migration.id)) {
      throw new MigrationError(
        'migrations_invalid',
        'Migrations must have unique identifiers in ascending order.',
        migration.id,
      );
    }
  });
  return migrations;
};

export type MigrationOptions = {
  leaseMs?: number;
  pollMs?: number;
  /** How long a process waits for another one's migrations before giving up. */
  waitMs?: number;
};

export class MigrationRunner {
  private readonly leaseMs: number;
  private readonly pollMs: number;
  private readonly waitMs: number;
  private readonly runId = randomUUID();

  constructor(
    private readonly db: Db,
    private readonly transaction: MigrationContext['transaction'],
    private readonly migrations: readonly Migration[],
    private readonly logger: Logger,
    options: MigrationOptions = {},
  ) {
    checkMigrations(migrations);
    this.leaseMs = options.leaseMs ?? 60_000;
    this.pollMs = options.pollMs ?? 500;
    this.waitMs = options.waitMs ?? 10 * 60_000;
  }

  private get history() {
    return this.db.collection<MigrationRecord>(migrationCollections.history);
  }
  private get locks() {
    return this.db.collection<Lock>(migrationCollections.lock);
  }
  private get context(): MigrationContext {
    return { db: this.db, transaction: this.transaction, logger: this.logger };
  }

  /** What has run, what hasn't, and who holds the lock. Read-only. */
  async status() {
    const records = await this.history.find({}, { sort: { _id: 1 } }).toArray();
    const byId = new Map(records.map((record) => [record._id, record]));
    const known = new Set(this.migrations.map(({ id }) => id));
    const pending = this.migrations.filter(({ id }) => byId.get(id)?.status !== 'applied');
    return {
      applied: records.filter(({ status }) => status === 'applied'),
      pending,
      failed: records.filter(({ status }) => status === 'failed'),
      /** Applied by a newer version: tolerated, so a rollback keeps working. */
      unknown: records.filter(({ _id }) => !known.has(_id)),
      lock: await this.locks.findOne({ _id: 'migrations' }),
    };
  }

  /** Read-only: what each pending migration would change. */
  async plan() {
    const { pending } = await this.status();
    return Promise.all(
      pending.map(async (migration) => ({
        id: migration.id,
        description: migration.description,
        destructive: migration.destructive === true,
        changes: migration.plan ? await migration.plan(this.context) : undefined,
      })),
    );
  }

  /** Refuses to continue while ordinary migrations are pending. Writes nothing. */
  async verify() {
    const pending = (await this.status()).pending.filter(({ destructive }) => !destructive);
    if (pending.length > 0) {
      throw new MigrationError(
        'schema_behind',
        'The database has pending migrations. Start the application, or run pnpm db:migrate --apply.',
        undefined,
        pending.map(({ id }) => id),
      );
    }
  }

  /**
   * Applies pending migrations, destructive ones only when asked. When nothing is pending it
   * writes nothing, so a process whose database user can't change the schema still starts.
   */
  async migrate({ destructive = false }: { destructive?: boolean } = {}) {
    const due = (pending: readonly Migration[]) =>
      pending.filter((migration) => destructive || !migration.destructive);
    const waiting = (await this.status()).pending;
    this.reportWaiting(waiting, destructive);
    if (due(waiting).length === 0) {
      return { applied: [] as string[] };
    }

    const token = randomUUID();
    const deadline = Date.now() + this.waitMs;
    while (!(await this.acquire(token))) {
      // Another process holds the lock; once it's done there may be nothing left to do.
      if (due((await this.status()).pending).length === 0) {
        return { applied: [] as string[] };
      }
      if (Date.now() > deadline) {
        throw new MigrationError(
          'migration_lock_timeout',
          'Another process has held the migration lock for too long.',
        );
      }
      await sleep(this.pollMs);
    }

    let lost = false;
    const heartbeat = setInterval(() => {
      void this.renew(token)
        .then((held) => {
          lost ||= !held;
        })
        .catch(() => {
          lost = true;
        });
    }, this.leaseMs / 3);
    heartbeat.unref();
    const applied: string[] = [];
    try {
      for (const migration of due((await this.status()).pending)) {
        if (lost || !(await this.renew(token))) {
          throw new MigrationError(
            'migration_lock_lost',
            'The migration lock expired while migrations were running.',
            migration.id,
          );
        }
        await this.run(migration);
        applied.push(migration.id);
      }
    } finally {
      clearInterval(heartbeat);
      await this.locks.deleteOne({ _id: 'migrations', owner: token }).catch(() => undefined);
    }
    return { applied };
  }

  private reportWaiting(pending: readonly Migration[], destructive: boolean) {
    const manual = pending.filter((migration) => migration.destructive);
    if (manual.length > 0 && !destructive) {
      this.logger.warn({
        event: 'migrations_need_operator',
        reason: 'destructive_migration_pending',
        keys: manual.map(({ id }) => id),
      });
    }
  }

  private async run(migration: Migration) {
    const startedAt = new Date();
    await this.history.updateOne(
      { _id: migration.id },
      {
        $set: {
          description: migration.description,
          destructive: migration.destructive === true,
          status: 'running',
          startedAt,
          runId: this.runId,
        },
        $unset: { failure: true, finishedAt: true, durationMs: true },
        $inc: { attempts: 1 },
      },
      { upsert: true },
    );
    this.logger.info({ event: 'migration_started', migration: migration.id });
    try {
      await migration.apply(this.context);
    } catch (error) {
      const { errorClass, errorCode } = describeError(error);
      await this.history
        .updateOne(
          { _id: migration.id },
          {
            $set: {
              status: 'failed',
              finishedAt: new Date(),
              failure: {
                ...(errorClass !== undefined && { errorClass }),
                ...(errorCode !== undefined && { errorCode }),
              },
            },
          },
        )
        .catch(() => undefined);
      throw new MigrationError(
        'migration_failed',
        'A migration failed. It is recorded and runs again at the next start.',
        migration.id,
        [],
        { cause: error },
      );
    }
    const finishedAt = new Date();
    const durationMs = finishedAt.getTime() - startedAt.getTime();
    await this.history.updateOne(
      { _id: migration.id },
      { $set: { status: 'applied', finishedAt, durationMs } },
    );
    this.logger.info({ event: 'migration_applied', migration: migration.id, durationMs });
  }

  /** Takes the lock if it's free or its lease ran out. */
  private async acquire(token: string) {
    const now = new Date();
    try {
      await this.locks.updateOne(
        { _id: 'migrations', expiresAt: { $lte: now } },
        {
          $set: {
            owner: token,
            acquiredAt: now,
            expiresAt: new Date(now.getTime() + this.leaseMs),
          },
        },
        { upsert: true },
      );
      return true;
    } catch (error) {
      // The lock exists and is held: the upsert collided with it.
      if (duplicateKey(error)) {
        return false;
      }
      throw error;
    }
  }

  /** Extends the lease; false if another process took it over. */
  private async renew(token: string) {
    const result = await this.locks.updateOne(
      { _id: 'migrations', owner: token },
      { $set: { expiresAt: new Date(Date.now() + this.leaseMs) } },
    );
    return result.matchedCount === 1;
  }
}
