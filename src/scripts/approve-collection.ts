import { parseArgs } from 'node:util';
import { createApp } from '../app.js';
import { readConfig } from '../config/config.js';
import { ApprovalRefused, Privacy } from '../modules/privacy/privacy.service.js';

/**
 * Support tool: lets one workspace take real responses, after its privacy and the owner's
 * policies have been reviewed, or withdraws that. Without --apply it only reports what would
 * change. See docs/runbooks/collection.md.
 */
const usage =
  'Usage: pnpm support:approve-collection --workspace <workspace id> --reference <ticket> ' +
  '--operator <staff id> [--revoke] [--apply]';

const main = async () => {
  const { values } = parseArgs({
    options: {
      workspace: { type: 'string' },
      reference: { type: 'string' },
      operator: { type: 'string' },
      revoke: { type: 'boolean', default: false },
      apply: { type: 'boolean', default: false },
    },
  });
  const { workspace, reference, operator, revoke, apply } = values;
  if (!workspace || !reference || !operator) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const app = await createApp(readConfig());
  try {
    const result = await app
      .get(Privacy)
      .approve({ orgId: workspace, approve: !revoke, reference, operator, apply });
    console.log(JSON.stringify(result, null, 2));
    if (!apply && result.changes) {
      console.log('Dry run: nothing changed. Run again with --apply to make this change.');
    }
  } catch (error) {
    console.error(error instanceof ApprovalRefused ? error.message : 'Approval failed.');
    process.exitCode = 1;
  } finally {
    await app.close();
  }
};

await main();
