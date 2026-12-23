import { createApp } from './app.js';
import { readConfig } from './config/config.js';
import { startupFailure } from './platform/logging/startup.js';
import { Logger, logLevels, type LogLevel } from './platform/logging/logger.js';

/**
 * Starts the API: validate configuration, connect, migrate, then serve. Any failure is reported
 * as one classified log line, without values, addresses or secrets, and the process exits 1.
 */
const main = async () => {
  const requested = process.env['LOG_LEVEL'];
  let logger = new Logger(
    logLevels.includes(requested as LogLevel) ? (requested as LogLevel) : 'info',
  );
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    const config = readConfig();
    logger = new Logger(config.log.level);
    app = await createApp(config, { logger });
    app.enableShutdownHooks();
    await app.listen(config.http.port, config.http.host);
    logger.info({ event: 'started', database: config.database.name });
  } catch (error) {
    logger.error(startupFailure(error));
    await app?.close().catch(() => undefined);
    process.exitCode = 1;
  }
};

await main();
