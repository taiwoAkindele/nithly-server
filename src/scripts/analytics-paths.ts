import { parseArgs } from 'node:util';
import { AddressCleanup, CleanupRefused, ReportsModule } from '../modules/reports/index.js';
import { report, runTool, ToolRefused } from '../platform/tooling/tool.js';

/**
 * Support tool: cleans the page addresses one website has recorded already, by today's rules and
 * the website's own. The old addresses can't be brought back. Without --apply it only counts. It
 * reports numbers and the website's rules, never an address. See docs/runbooks/analytics-paths.md.
 */
const usage =
  'Usage: pnpm support:analytics-paths --workspace <workspace id> --website <website id> ' +
  '--operator <staff id> --reference <ticket> [--apply --confirm <database>]';

const { values } = parseArgs({
  options: {
    workspace: { type: 'string' },
    website: { type: 'string' },
    operator: { type: 'string' },
    reference: { type: 'string' },
    apply: { type: 'boolean', default: false },
    confirm: { type: 'string' },
  },
});
const { workspace, website, operator, reference, apply } = values;
if (!workspace || !website || !operator || !reference) {
  process.stderr.write(`${usage}\n`);
  process.exitCode = 2;
} else {
  await runTool(
    {
      name: 'support:analytics-paths',
      apply,
      confirm: values.confirm,
      modules: [ReportsModule],
    },
    async ({ app, config }) => {
      try {
        report({
          database: config.database.name,
          ...(await app
            .get(AddressCleanup)
            .run({ orgId: workspace, websiteId: website, operator, reference, apply })),
          operator,
        });
      } catch (error) {
        throw error instanceof CleanupRefused ? new ToolRefused(error.message) : error;
      }
    },
  );
}
