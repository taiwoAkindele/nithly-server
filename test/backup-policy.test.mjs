import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkBackups } from '../dist/platform/safety/backup-policy.js';

/** Synthetic answers in the shape of the Atlas Admin API. No database and no network. */
const now = new Date('2026-12-31T12:00:00Z');
const ago = (days) => new Date(now.getTime() - days * 86_400_000).toISOString();
const item = (frequencyType, retentionValue, retentionUnit = 'days') => ({
  ...{ frequencyType, retentionValue, retentionUnit, frequencyInterval: 1, id: 'x' },
});
const good = {
  schedule: { policies: [{ policyItems: [item('daily', 7), item('weekly', 5, 'weeks')] }] },
  snapshots: {
    totalCount: 1,
    results: [{ id: 'a', createdAt: ago(3), expiresAt: ago(-4), snapshotType: 'scheduled' }],
  },
  exports: { totalCount: 0, results: [] },
};
const check = (changes = {}) => checkBackups({ ...good, ...changes }, { maxAgeDays: 35, now });
const about = ({ tooLong }) => tooLong.map(({ what }) => what);

test('backups that all end in time are safe', () => {
  assert.deepEqual([check().safe, check().tooLong, check().unknown], [true, [], []]);
});

test('anything that outlives the ledger’s cover is named, whichever way it is kept', () => {
  const schedule = {
    policies: [{ policyItems: [item('monthly', 12, 'months'), item('weekly', 5, 'weeks')] }],
    extraRetentionSettings: [{ frequencyType: 'yearly', retentionDays: 400 }],
    restoreWindowDays: 40,
    autoExportEnabled: true,
  };
  assert.deepEqual(about(check({ schedule })), [
    'policy: monthly',
    'extra retention: yearly',
    'point-in-time recovery',
    'automatic export: exported copies never expire by themselves',
  ]);
  // Lowering the policy doesn’t shorten what was taken before, nor what was taken by hand.
  const results = [
    { id: 'hand', createdAt: ago(1), expiresAt: ago(-364), snapshotType: 'onDemand' },
    { id: 'old', createdAt: ago(60), expiresAt: ago(-300), snapshotType: 'scheduled' },
    { id: 'forever', createdAt: ago(1), snapshotType: 'scheduled' },
    { id: 'fine', createdAt: ago(1), expiresAt: ago(-6), snapshotType: 'scheduled' },
  ];
  assert.deepEqual(check({ snapshots: { results } }).tooLong, [
    { what: 'snapshots taken by hand', ids: ['hand'] },
    { what: 'snapshots taken by the schedule', ids: ['old', 'forever'] },
  ]);
  const jobs = [
    { id: 'gone', createdAt: ago(90), state: 'Successful' },
    { id: 'undated', state: 'Successful' },
    { id: 'failed', createdAt: ago(90), state: 'Failed' },
  ];
  assert.deepEqual(check({ exports: { results: jobs } }).tooLong[0].ids, ['gone', 'undated']);
});

test('what can’t be read is never called safe', () => {
  for (const [changes, expected] of [
    [{ schedule: undefined }, 'schedule: not given'],
    [{ schedule: { policies: [] } }, 'schedule: not understood'],
    [{ snapshots: 'unreadable' }, 'snapshots: not understood'],
    [{ exports: { items: [] } }, 'exports: not understood'],
    [
      { snapshots: { totalCount: 900, results: [] } },
      'snapshots: only a part of them is in the file',
    ],
  ]) {
    const { safe, unknown } = check(changes);
    assert.deepEqual([safe, unknown], [false, [expected]]);
  }
});

test('the command reads the files it is given and says so by its exit code', async (context) => {
  const folder = mkdtempSync(join(tmpdir(), 'nithly-backups-'));
  context.after(() => rmSync(folder, { recursive: true }));
  const run = (args, env = {}) =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        ['dist/scripts/backup-check.js', ...args],
        { env: { PATH: process.env.PATH, ...env } },
        (error, stdout) => resolve({ code: error?.code ?? 0, stdout }),
      );
    });
  const recent = { ...good, snapshots: { results: [] } };
  const files = Object.entries(recent).flatMap(([name, content]) => {
    const path = join(folder, `${name}.json`);
    // As Windows PowerShell writes it.
    writeFileSync(path, `\uFEFF${JSON.stringify(content)}`, 'utf16le');
    return [`--${name}`, path];
  });
  const fine = await run(files, { BACKUP_MAX_AGE_DAYS: '35' });
  assert.equal(fine.code, 0, fine.stdout);
  assert.equal(JSON.parse(fine.stdout).safe, true);
  assert.equal((await run([...files, '--max-age-days', '10'])).code, 1);
  assert.equal((await run(files)).code, 2, 'without a limit there is nothing to compare with');
  assert.equal(
    (await run(['--schedule', join(folder, 'none')], { BACKUP_MAX_AGE_DAYS: '35' })).code,
    1,
  );
});
