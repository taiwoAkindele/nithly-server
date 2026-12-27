import { parseArgs } from 'node:util';
import { AnalyticsLimits, AnalyticsModule, LimitRefused } from '../modules/analytics/index.js';
import { report, runTool, ToolRefused } from '../platform/tooling/tool.js';

/**
 * Sets one workspace's daily allowance of production analytics events, or with --default
 * removes it so the configured ANALYTICS_DAILY_EVENTS applies. Without --apply it only reports
 * what would change. See docs/runbooks/analytics-limits.md.
 */
const usage =
  'Usage: pnpm support:analytics-limit --workspace <workspace id> (--events <100-100000000> | --default) ' +
  '[--apply --confirm <database>]';

const { values } = parseArgs({
  options: {
    workspace: { type: 'string' },
    events: { type: 'string' },
    default: { type: 'boolean', default: false },
    apply: { type: 'boolean', default: false },
    confirm: { type: 'string' },
  },
});
const events = values.events === undefined ? undefined : Number(values.events);
const valid =
  values.workspace &&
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
          await app
            .get(AnalyticsLimits)
            .setDailyEvents({ orgId, events: events ?? null, apply: values.apply }),
        );
      } catch (error) {
        throw error instanceof LimitRefused ? new ToolRefused(error.message) : error;
      }
    },
  );
}
