import { MongoServerError, MongoServerSelectionError } from 'mongodb';
import { ConfigError } from '../../config/config.js';
import { ReplicaSetRequired } from '../../database/database.js';
import { MigrationError } from '../../database/migrations.js';
import { ReleaseTooOld } from '../safety/continuity.js';
import { describeError, type LogFields } from './logger.js';

/** MongoDB error codes for a refused login or a missing privilege. */
const authenticationFailed = 18;
const unauthorized = 13;

const hints: Record<string, string> = {
  database_unreachable:
    'MongoDB could not be reached. Check MONGODB_URI, the network and TLS settings.',
  database_auth_failed: 'MongoDB refused the credentials in MONGODB_URI.',
  database_unauthorized:
    'The MongoDB user lacks a privilege it needs on MONGODB_DATABASE, such as creating indexes for migrations.',
  database_not_replica_set: 'MongoDB must run as a replica set, which transactions need.',
  migration_failed:
    'A migration failed and was recorded. Fix the cause and start again: it runs again then.',
  migration_lock_timeout:
    'Another process held the migration lock too long. Check for a stuck process, or wait for its lease to expire.',
  migration_lock_lost: 'The migration lock expired during a migration. Start again.',
  schema_behind: 'Pending migrations. Start the application or run pnpm db:migrate with apply.',
  migrations_invalid: 'The migration list is out of order or has a malformed identifier.',
  release_too_old:
    'A newer release has used this database, and this one can’t safely follow it. Deploy that release, or a later one.',
  listen_failed: 'The server could not listen on HOST and PORT.',
};

/**
 * Turns a startup failure into one log line with a reason code: configuration (which variables),
 * database (reachability, credentials, privileges, topology), migrations (which one) or the
 * listener. The error's message is never logged: it can contain a URI or a value.
 */
export const startupFailure = (error: unknown): LogFields => {
  const failure = (reason: string, fields: Partial<LogFields> = {}): LogFields => ({
    event: 'startup_failed',
    reason,
    ...(hints[reason] && { hint: hints[reason] }),
    ...fields,
  });
  if (error instanceof ConfigError) {
    // Its message is a fixed sentence naming the rule, never a value.
    return failure('config_invalid', { keys: error.keys, hint: error.message });
  }
  if (error instanceof MigrationError) {
    const cause = error.cause === undefined ? {} : describeError(error.cause);
    return failure(error.reason, {
      ...(error.migration && { migration: error.migration }),
      ...(error.pending.length > 0 && { keys: error.pending }),
      ...(cause.errorClass && { errorClass: cause.errorClass }),
      ...(cause.errorCode !== undefined && { errorCode: cause.errorCode }),
    });
  }
  if (error instanceof ReleaseTooOld) {
    return failure('release_too_old');
  }
  if (error instanceof ReplicaSetRequired) {
    return failure('database_not_replica_set');
  }
  const { errorClass, errorCode } = describeError(error);
  const classified = {
    ...(errorClass && { errorClass }),
    ...(errorCode !== undefined && { errorCode }),
  };
  if (error instanceof MongoServerSelectionError) {
    return failure('database_unreachable', classified);
  }
  if (error instanceof MongoServerError && error.code === authenticationFailed) {
    return failure('database_auth_failed', classified);
  }
  if (error instanceof MongoServerError && error.code === unauthorized) {
    return failure('database_unauthorized', classified);
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && ['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL'].includes(code)) {
    return failure('listen_failed', classified);
  }
  return failure('startup_failed', { ...classified, ...describeError(error) });
};
