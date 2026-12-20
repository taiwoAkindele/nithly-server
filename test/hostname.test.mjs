import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { normalizeHostname } from '@nithly/contracts';

// The same cases run in nithly-web against its copy of the rules.
const cases = JSON.parse(
  await readFile(new URL('../packages/contracts/hostname.cases.json', import.meta.url), 'utf8'),
);

test('host names are normalised by the shared cases', () => {
  assert.ok(cases.length >= 40);
  for (const { input, allowReserved = false, reason, hostname, discarded } of cases) {
    const expected = reason ? { ok: false, reason } : { ok: true, hostname, discarded };
    assert.deepEqual(normalizeHostname(input, { allowReserved }), expected, JSON.stringify(input));
  }
});
