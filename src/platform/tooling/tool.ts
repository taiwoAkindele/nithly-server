import 'reflect-metadata';
import { type INestApplicationContext, Module, type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { type Config, readConfig } from '../../config/config.js';
import { RuntimeModule } from '../../config/runtime.module.js';
import { DatabaseModule, type SchemaMode } from '../../database/database.module.js';
import { CommonModule } from '../../common/common.module.js';
import { CoreModule } from '../../core/core.module.js';
import { FrameworkLogger, Logger } from '../logging/logger.js';
import { startupFailure } from '../logging/startup.js';

/**
 * Maintenance and support scripts. Each runs in a tooling context: the modules it needs, with no
 * HTTP listener, no background jobs (so no emails or retention sweeps) and no mail transport. It
 * names its target and mode before doing anything, changes nothing without --apply, and with
 * --apply requires --confirm followed by the database's name.
 *
 * Routine customer operations belong in the product's authenticated, audited interfaces; these
 * scripts are for engineering maintenance and exceptional support cases only.
 */
export class ToolRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolRefused';
  }
}

export type ToolRun = {
  /** As run: `support:clean-deliveries`. */
  name: string;
  apply: boolean;
  /** Only reads: there is nothing to apply. */
  readOnly?: boolean;
  /** The database name typed after --confirm. */
  confirm: string | undefined;
  /** The feature modules the script uses. */
  modules?: readonly Type[];
  /** `verify` (the default) refuses to run on a database with pending migrations. */
  schema?: SchemaMode;
};

export type ToolContext = { app: INestApplicationContext; config: Config; logger: Logger };

/** Log lines go to standard error, so standard output holds only the report. */
const standardError = (line: string) => {
  process.stderr.write(`${line}\n`);
};

/** Everything that could reach outside the database is switched off. */
const quiet = (config: Config): Config => ({
  ...config,
  jobs: { ...config.jobs, runner: false },
  safety: { ...config.safety, watch: false },
  mail: { ...config.mail, transport: undefined, notifications: false },
  customerEmail: { ...config.customerEmail, transport: undefined },
});

const banner = (run: ToolRun, config: Config) => {
  const lines = [
    `nithly ${run.name}`,
    `  database  ${config.database.name} on ${config.database.hosts.join(', ')}`,
    `  mode      ${run.readOnly ? 'read-only' : run.apply ? 'apply: changes will be written' : 'dry run: nothing will change'}`,
  ];
  process.stderr.write(`${lines.join('\n')}\n`);
};

/**
 * Runs a script's work in a tooling context and sets the exit code: 0 done, 1 failed, 2 refused
 * or misused. Failures are reported without messages, which can hold data.
 */
export const runTool = async (run: ToolRun, work: (context: ToolContext) => Promise<void>) => {
  let logger = new Logger('warn', standardError);
  let app: INestApplicationContext | undefined;
  try {
    const config = quiet(readConfig());
    logger = new Logger(config.log.level === 'info' ? 'warn' : config.log.level, standardError);
    banner(run, config);
    if (run.apply && run.confirm !== config.database.name) {
      throw new ToolRefused(
        `To change this database, add --confirm ${config.database.name} to the command.`,
      );
    }

    @Module({
      imports: [
        RuntimeModule.with(config, logger, run.schema ?? 'verify'),
        DatabaseModule,
        CoreModule,
        CommonModule,
        ...(run.modules ?? []),
      ],
    })
    class ToolModule {}

    app = await NestFactory.createApplicationContext(ToolModule, {
      abortOnError: false,
      logger: new FrameworkLogger(logger),
    });
    await work({ app, config, logger });
    if (!run.apply && !run.readOnly) {
      process.stderr.write(
        'Dry run: nothing changed. Run again with --apply to make the changes.\n',
      );
    }
  } catch (error) {
    if (error instanceof ToolRefused) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 2;
    } else {
      logger.error({ ...startupFailure(error), event: 'tool_failed' });
      process.stderr.write(`${run.name} failed. See the log line above for the reason.\n`);
      process.exitCode = 1;
    }
  } finally {
    await app?.close().catch(() => undefined);
    // If startup failed before Nest returned the context, its connection is still open; a
    // script has finished either way. The timer doesn't keep the process alive by itself.
    setTimeout(() => process.exit(), 2_000).unref();
  }
};

/** Prints a result as JSON on standard output, where scripts can read it. */
export const report = (value: unknown) => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
};
