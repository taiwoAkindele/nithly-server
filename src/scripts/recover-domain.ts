import { parseArgs } from 'node:util';
import {
  DomainRecovery,
  DomainRecoveryModule,
  RecoveryRefused,
} from '../modules/websites/index.js';
import { report, runTool, ToolRefused } from '../platform/tooling/tool.js';

/**
 * Support tool: moves a verified domain claim to the workspace that proves control of it now.
 * Without --apply it only reports what would change. See docs/runbooks/domains.md.
 */
const usage =
  'Usage: pnpm support:recover-domain --hostname <host> --website <claimant website id> ' +
  '--reference <ticket> --operator <staff id> [--apply --confirm <database>]';

const { values } = parseArgs({
  options: {
    hostname: { type: 'string' },
    website: { type: 'string' },
    reference: { type: 'string' },
    operator: { type: 'string' },
    apply: { type: 'boolean', default: false },
    confirm: { type: 'string' },
  },
});
const { hostname, website, reference, operator, apply } = values;
if (!hostname || !website || !reference || !operator) {
  process.stderr.write(`${usage}\n`);
  process.exitCode = 2;
} else {
  await runTool(
    {
      name: 'support:recover-domain',
      apply,
      confirm: values.confirm,
      modules: [DomainRecoveryModule],
    },
    async ({ app }) => {
      try {
        report(
          await app
            .get(DomainRecovery)
            .recover({ hostname, claimantWebsiteId: website, reference, operator, apply }),
        );
      } catch (error) {
        // Its messages are fixed sentences, safe to show.
        throw error instanceof RecoveryRefused ? new ToolRefused(error.message) : error;
      }
    },
  );
}
