import { parseArgs } from 'node:util';
import { createApp } from '../app.js';
import { readConfig } from '../config/config.js';
import { DomainRecovery, RecoveryRefused } from '../modules/websites/domain-recovery.service.js';

/**
 * Support tool: moves a verified domain claim to the workspace that proves control of it now.
 * Without --apply it only reports what would change. See docs/runbooks/domains.md.
 */
const usage =
  'Usage: pnpm support:recover-domain --hostname <host> --website <claimant website id> ' +
  '--reference <ticket> --operator <staff id> [--apply]';

const main = async () => {
  const { values } = parseArgs({
    options: {
      hostname: { type: 'string' },
      website: { type: 'string' },
      reference: { type: 'string' },
      operator: { type: 'string' },
      apply: { type: 'boolean', default: false },
    },
  });
  const { hostname, website, reference, operator, apply } = values;
  if (!hostname || !website || !reference || !operator) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const app = await createApp(readConfig());
  try {
    const result = await app
      .get(DomainRecovery)
      .recover({ hostname, claimantWebsiteId: website, reference, operator, apply });
    console.log(JSON.stringify(result, null, 2));
    if (!apply) {
      console.log('Dry run: nothing changed. Run again with --apply to make this change.');
    }
  } catch (error) {
    console.error(error instanceof RecoveryRefused ? error.message : 'Recovery failed.');
    process.exitCode = 1;
  } finally {
    await app.close();
  }
};

await main();
