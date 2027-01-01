import { parseArgs } from 'node:util';
import { AnalyticsLimits, AnalyticsModule, LimitRefused } from '../modules/analytics/index.js';
import { report, runTool, ToolRefused } from '../platform/tooling/tool.js';

/**
 * Sets how many analytics events a day one website may send, or each website of a workspace, or
 * with --default removes that number so the next one applies: the workspace's, then the configured
 * ANALYTICS_DAILY_EVENTS. Without --apply it only reports what would change. See docs/runbooks/analytics-limits.md.
 */
const usage =
  'Usage: pnpm support:analytics-limit --workspace <workspace id> [--website <website id>] (--events <100-100000000> | --default) ' +
  '[--apply --confirm <database>]';

const { values } = parseArgs({
  options: {
    workspace: { type: 'string' },
    website: { type: 'string' },
    events: { type: 'string' },
    default: { type: 'boolean', default: false },
    apply: { type: 'boolean', default: false },
    confirm: { type: 'string' },
  },
});
const events = values.events === undefined ? undefined : Number(values.events);
const valid =
  values.workspace &&
  values.website !== '' &&
  (values.default
    ? events === undefined
    : events !== undefined && Number.isInteger(events) && events >= 100 && events <= 100_000_000);
if (!valid || !values.workspace) {
  process.stderr.write(`${usage}\n`);
  process.exitCode = 2;
} else {
  const orgId = values.workspace;
  await runTool(
    {
      name: 'support:analytics-limit',
      apply: values.apply,
      confirm: values.confirm,
      modules: [AnalyticsModule],
    },
    async ({ app }) => {
      try {
        report(
          await app.get(AnalyticsLimits).setDailyEvents({
            orgId,
            websiteId: values.website,
            events: events ?? null,
            apply: values.apply,
          }),
        );
      } catch (error) {
        throw error instanceof LimitRefused ? new ToolRefused(error.message) : error;
      }
    },
  );
}
