import { Global, Inject, Injectable, Module, type OnModuleInit } from '@nestjs/common';
import { migrations } from '../migrations/index.js';
import { Logger } from '../platform/logging/logger.js';
import { Database } from './database.js';
import { MigrationRunner, type MigrationOptions } from './migrations.js';
import { reviewPrivileges } from './privileges.js';

/**
 * `migrate` for the application; `verify` for tools, which never change the schema; `inspect`
 * for the migration commands themselves, which decide what to run.
 */
export type SchemaMode = 'migrate' | 'verify' | 'inspect';
export const SCHEMA_MODE = Symbol('schema mode');

/**
 * Brings the database up before anything uses it: connect, check the replica set, review the
 * user's privileges, then apply pending migrations (or, for tools, refuse if any are pending).
 * Jobs start and requests are served only after this has finished.
 */
@Injectable()
export class DatabaseStartup implements OnModuleInit {
  private ready = false;

  constructor(
    private readonly database: Database,
    private readonly logger: Logger,
    @Inject(SCHEMA_MODE) private readonly mode: SchemaMode,
  ) {}

  get isReady() {
    return this.ready;
  }

  runner(options?: MigrationOptions) {
    return new MigrationRunner(
      this.database.db,
      (operation) => this.database.transaction(operation),
      migrations,
      this.logger,
      options,
    );
  }

  async onModuleInit() {
    try {
      await this.database.connect();
      await this.reviewPrivileges();
      const runner = this.runner();
      if (this.mode === 'migrate') {
        const { applied } = await runner.migrate();
        if (applied.length > 0) {
          this.logger.info({ event: 'migrations_applied', count: applied.length, keys: applied });
        }
      } else if (this.mode === 'verify') {
        await runner.verify();
      }
    } catch (error) {
      // Startup stops here; don't leave the connection open behind it.
      await this.database.onModuleDestroy().catch(() => undefined);
      throw error;
    }
    this.ready = true;
  }

  /** Reported, not enforced: the same check, with the same outcome, in every deployment. */
  private async reviewPrivileges() {
    try {
      const findings = await reviewPrivileges(this.database.db);
      if (findings.length > 0) {
        this.logger.warn({
          event: 'database_privileges_broad',
          reason: 'least_privilege',
          keys: findings,
          hint: 'The database user can do more than this application needs. Grant read and write on its own database only.',
        });
      }
    } catch {
      this.logger.warn({ event: 'database_privileges_unknown' });
    }
  }
}

@Global()
@Module({ providers: [Database, DatabaseStartup], exports: [Database, DatabaseStartup] })
export class DatabaseModule {}
