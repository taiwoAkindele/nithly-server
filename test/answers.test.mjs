import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { checkAnswers, formDefinition } from '@nithly/contracts';

// The same cases run in nithly-web, whose Preview applies its copy of the rules.
const { definition, cases } = JSON.parse(
  await readFile(new URL('../packages/contracts/answers.cases.json', import.meta.url), 'utf8'),
);

test('answers are checked by the shared cases', () => {
  const form = formDefinition.parse(definition);
  assert.ok(cases.length >= 15);
  for (const { answers, result } of cases) {
    const checked = JSON.parse(JSON.stringify(checkAnswers(form, answers)));
    assert.deepEqual(checked, result, JSON.stringify(answers));
  }
});
