import { parseArgs } from 'node:util';
import { AnalyticsModule, CheckRefused, CollectionCheck } from '../modules/analytics/index.js';
import { report, runTool, ToolRefused } from '../platform/tooling/tool.js';

/**
 * Support tool: whether the running deployment takes in visits. It asks the public address as a
 * visitor of a real, verified website would, and for `off` watches every server for six minutes.
 * Required before and after going back to an earlier release. See docs/deployment.md.
 */
const usage =
  'Usage: pnpm support:analytics-check --workspace <workspace id> --website <website id> --expect <on|off>';

const { values } = parseArgs({
  options: {
    workspace: { type: 'string' },
    website: { type: 'string' },
    expect: { type: 'string' },
  },
});
const { workspace, website, expect } = values;
if (!workspace || !website || (expect !== 'on' && expect !== 'off')) {
  process.stderr.write(`${usage}\n`);
  process.exitCode = 2;
} else {
  await runTool(
    {
      name: 'support:analytics-check',
      apply: false,
      readOnly: true,
      confirm: undefined,
      modules: [AnalyticsModule],
    },
    async ({ app }) => {
      try {
        const result = await app
          .get(CollectionCheck)
          .run({ orgId: workspace, websiteId: website, expect });
        report(result);
        process.exitCode = result.confirmed ? 0 : 1;
      } catch (error) {
        throw error instanceof CheckRefused ? new ToolRefused(error.message) : error;
      }
    },
  );
}
