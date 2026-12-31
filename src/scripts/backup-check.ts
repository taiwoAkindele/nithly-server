import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { type BackupReport, checkBackups } from '../platform/safety/backup-policy.js';
import { report } from '../platform/tooling/tool.js';

/**
 * Says whether any backup outlives what the safety ledger covers, from files an operator exported
 * from the database host. It opens those files and nothing else: no database, no host account.
 * It deletes nothing. See docs/runbooks/recovery.md.
 */
const usage = `Usage: pnpm support:backup-check --schedule <file> --snapshots <file> --exports <file>
  [--max-age-days <days>]

Each file is the output of the Atlas CLI for the cluster:
  atlas backups schedule describe <cluster> -o json
  atlas backups snapshots list <cluster> --limit 500 -o json
  atlas backups exports jobs list <cluster> --limit 500 -o json

--max-age-days: the oldest backup allowed. Without it, BACKUP_MAX_AGE_DAYS is used.
Exit code: 0 nothing is kept too long; 1 something is, or it can't be told; 2 misuse.`;

const { values } = parseArgs({
  options: {
    schedule: { type: 'string' },
    snapshots: { type: 'string' },
    exports: { type: 'string' },
    'max-age-days': { type: 'string' },
  },
});
const maxAgeDays = Number(values['max-age-days'] ?? process.env['BACKUP_MAX_AGE_DAYS']);
const names = ['schedule', 'snapshots', 'exports'] as const;

/** The file's content, or its name if it can't be read, which the check then reports. */
const read = (path: string): unknown => {
  try {
    // Windows shells write UTF-16 or a byte order mark when output is sent to a file.
    const bytes = readFileSync(path);
    const text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : String(bytes);
    return JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
  } catch {
    return 'unreadable';
  }
};

if (!Number.isInteger(maxAgeDays) || maxAgeDays < 1 || names.every((name) => !values[name])) {
  process.stderr.write(`${usage}\n`);
  process.exitCode = 2;
} else {
  const given: BackupReport = {};
  for (const name of names) {
    const path = values[name];
    if (path) {
      given[name] = read(path);
    }
  }
  const result = checkBackups(given, { maxAgeDays });
  report({ maxAgeDays, ...result });
  process.exitCode = result.safe ? 0 : 1;
}
