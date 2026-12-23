import type { LoggerService } from '@nestjs/common';

/**
 * Structured logs: one JSON object per line on standard output, for whatever collects them. No
 * provider is involved or required.
 *
 * Only the fields below exist, and each holds a code, an identifier or a number set by the code
 * itself: never a message, a request body, a path with its values, a query string, a cookie, an
 * address or a person's details. Values are checked again when written, and anything that doesn't
 * look like a code is replaced, so a mistake can't put personal data in the logs.
 */
export const logLevels = ['silent', 'error', 'warn', 'info', 'debug'] as const;
export type LogLevel = (typeof logLevels)[number];

export type LogFields = {
  /** What happened, in snake_case: `request`, `job_finished`, `startup_failed`. */
  event: string;
  requestId?: string;
  surface?: 'dashboard' | 'public';
  /** The route's template (`/api/v1/organizations/:orgId`), never the requested path. */
  route?: string;
  method?: string;
  status?: number;
  durationMs?: number;
  jobType?: string;
  jobId?: string;
  attempt?: number;
  outcome?: string;
  /** A reason code such as `config_invalid` or `timeout`. */
  reason?: string;
  errorClass?: string;
  errorCode?: string | number;
  /** Names, such as the configuration variables involved. Never their values. */
  keys?: readonly string[];
  migration?: string;
  count?: number;
  database?: string;
  /** A fixed explanation written in the code, such as a configuration rule. */
  hint?: string;
  /** Stack frames without the error's message. */
  stack?: readonly string[];
};

export type LogSink = (line: string) => void;

const rank: Record<LogLevel, number> = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };
const redacted = '[redacted]';

/** Codes, identifiers, route templates and names: no spaces, no `@`, nothing long. */
const code = /^[A-Za-z0-9_.:/{}-]{1,160}$/;
/** Fixed sentences from the code: letters and punctuation only, no digits or `@`. */
const sentence = /^[A-Za-z_ ,.'’()\-:]{1,240}$/;
/** `at name (file:line:column)` with nothing else. */
const frame = /^at [\w$.<>[\] ]{0,120}\(?(?:file:\/\/|node:)?[\w./\-:]{1,240}:\d+:\d+\)?$/;

const clean = (key: keyof LogFields, value: unknown): unknown => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (key === 'keys' && Array.isArray(value)) {
    return value.slice(0, 50).map((item) => (code.test(String(item)) ? item : redacted));
  }
  if (key === 'stack' && Array.isArray(value)) {
    return value
      .slice(0, 12)
      .map((item) => String(item).trim())
      .filter((item) => frame.test(item));
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  if (key === 'hint') {
    return sentence.test(value) ? value : redacted;
  }
  return code.test(value) ? value : redacted;
};

const allowed = new Set<keyof LogFields>([
  'event',
  'requestId',
  'surface',
  'route',
  'method',
  'status',
  'durationMs',
  'jobType',
  'jobId',
  'attempt',
  'outcome',
  'reason',
  'errorClass',
  'errorCode',
  'keys',
  'migration',
  'count',
  'database',
  'hint',
  'stack',
]);

const standardOutput: LogSink = (line) => {
  process.stdout.write(`${line}\n`);
};

export class Logger {
  constructor(
    readonly level: LogLevel = 'info',
    private readonly sink: LogSink = standardOutput,
  ) {}

  error(fields: LogFields) {
    this.write('error', fields);
  }
  warn(fields: LogFields) {
    this.write('warn', fields);
  }
  info(fields: LogFields) {
    this.write('info', fields);
  }
  debug(fields: LogFields) {
    this.write('debug', fields);
  }

  private write(level: Exclude<LogLevel, 'silent'>, fields: LogFields) {
    if (rank[level] > rank[this.level]) {
      return;
    }
    const entry: Record<string, unknown> = { time: new Date().toISOString(), level };
    for (const [key, value] of Object.entries(fields)) {
      if (allowed.has(key as keyof LogFields) && value !== undefined) {
        const safe = clean(key as keyof LogFields, value);
        if (safe !== undefined) {
          entry[key] = safe;
        }
      }
    }
    try {
      this.sink(JSON.stringify(entry));
    } catch {
      // Logging never breaks the work being logged.
    }
  }
}

/** An error's class and code, and its stack frames without the message, which may hold data. */
export const describeError = (
  error: unknown,
): Pick<LogFields, 'errorClass' | 'errorCode' | 'stack'> => {
  if (!(error instanceof Error)) {
    return { errorClass: typeof error };
  }
  const { code: errorCode, codeName } = error as { code?: unknown; codeName?: unknown };
  const errorValue =
    typeof codeName === 'string'
      ? codeName
      : typeof errorCode === 'string' || typeof errorCode === 'number'
        ? errorCode
        : undefined;
  return {
    errorClass: error.constructor.name || error.name,
    ...(errorValue !== undefined && { errorCode: errorValue }),
    ...(error.stack && {
      stack: error.stack
        .split('\n')
        .slice(1)
        .map((line) => line.trim()),
    }),
  };
};

/**
 * Nest's own messages are free text (they can quote values), so only their level and context
 * are kept. Routine messages (module and route registration) are dropped.
 */
export class FrameworkLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log() {}
  verbose() {}
  debug() {}

  warn(_message: unknown, ...context: unknown[]) {
    this.logger.warn({ event: 'framework_warning', ...this.origin(context) });
  }

  error(message: unknown, ...context: unknown[]) {
    this.logger.error({
      event: 'framework_error',
      ...this.origin(context),
      ...(message instanceof Error && describeError(message)),
    });
  }

  private origin(context: unknown[]) {
    const name = context.findLast((item) => typeof item === 'string');
    return typeof name === 'string' ? { reason: name } : {};
  }
}
