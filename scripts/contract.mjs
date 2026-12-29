// The API contract as data: every schema @nithly/contracts exports, as the JSON Schema of what a
// client may send or receive, with the permission model, and the host name and answer cases. The dashboard
// keeps a copy of this file and tests its own schemas against it, so the repositories build and
// test independently. Run after `pnpm build`:
//   node scripts/contract.mjs          writes contract/api-contract.json
//   node scripts/contract.mjs --check  fails if that file is out of date
import { readFile, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import * as contracts from '@nithly/contracts';

const target = new URL('../contract/api-contract.json', import.meta.url);
const cases = new URL('../packages/contracts/hostname.cases.json', import.meta.url);
const answerCases = new URL('../packages/contracts/answers.cases.json', import.meta.url);

const isSchema = (value) => typeof value === 'object' && value !== null && '_zod' in value;

const schemas = Object.fromEntries(
  Object.entries(contracts)
    .filter(([, value]) => isSchema(value))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, schema]) => [
      name,
      z.toJSONSchema(schema, { unrepresentable: 'any', io: 'input' }),
    ]),
);

const contract = {
  description:
    'Generated from nithly-server/packages/contracts by scripts/contract.mjs. Do not edit by hand.',
  apiBase: contracts.apiBase,
  permissions: contracts.permissions,
  rolePermissions: contracts.rolePermissions,
  hostnameCases: JSON.parse(await readFile(cases, 'utf8')),
  answerCases: JSON.parse(await readFile(answerCases, 'utf8')),
  schemas,
};
const text = `${JSON.stringify(contract, null, 2)}\n`;

if (process.argv.includes('--check')) {
  const current = await readFile(target, 'utf8').catch(() => '');
  if (current !== text) {
    console.error(
      'contract/api-contract.json is out of date. Run `pnpm contract:export`, review the change ' +
        'and copy the file to nithly-web/contract/ (see docs/api-contract.md).',
    );
    process.exit(1);
  }
  console.log(`contract/api-contract.json is up to date (${Object.keys(schemas).length} schemas).`);
} else {
  await writeFile(target, text);
  console.log(`Wrote contract/api-contract.json (${Object.keys(schemas).length} schemas).`);
}
