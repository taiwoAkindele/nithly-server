import { parseArgs } from 'node:util';
import { createApp } from '../app.js';
import { readConfig } from '../config/config.js';
import { Privacy } from '../modules/privacy/privacy.service.js';

/**
 * One-off move from support approval to self-service activation. Approval records and audit events
 * stay. Workspaces whose approval support last withdrew become suspended. Without --apply it only
 * reports. Run it once per environment, with the owner's approval.
 */
const main = async () => {
  const { values } = parseArgs({
    options: { operator: { type: 'string' }, apply: { type: 'boolean', default: false } },
  });
  if (!values.operator) {
    console.error('Usage: pnpm support:migrate-collection --operator <staff id> [--apply]');
    process.exitCode = 2;
    return;
  }
  const config = readConfig();
  const app = await createApp(config);
  try {
    const result = await app
      .get(Privacy)
      .migrate({ operator: values.operator, apply: values.apply });
    console.log(JSON.stringify({ database: config.MONGODB_DATABASE, ...result }, null, 2));
    if (!values.apply) {
      console.log('Dry run: nothing changed. Run again with --apply to make these changes.');
    }
  } catch {
    console.error('The migration failed.');
    process.exitCode = 1;
  } finally {
    await app.close();
  }
};

await main();
