import { parseArgs } from 'node:util';
import { DeliveryRecords, NotificationsModule } from '../modules/notifications/index.js';
import { ResponseRecords, SubmissionsModule } from '../modules/submissions/index.js';
import { crossTenant, systemScope } from '../platform/access/scopes.js';
import { report, runTool } from '../platform/tooling/tool.js';

/**
 * Support tool: removes team email delivery records whose response no longer exists. Responses
 * deleted before deletion covered these records left them behind; they hold a team member's ID and
 * the response's ID, nothing about the respondent. Without --apply it only counts them.
 */
const usage =
  'Usage: pnpm support:clean-deliveries --operator <staff id> [--workspace <workspace id>] ' +
  '[--apply --confirm <database>]';
const batch = 500;

const { values } = parseArgs({
  options: {
    operator: { type: 'string' },
    workspace: { type: 'string' },
    apply: { type: 'boolean', default: false },
    confirm: { type: 'string' },
  },
});
if (!values.operator) {
  process.stderr.write(`${usage}\n`);
  process.exitCode = 2;
} else {
  const operator = values.operator;
  await runTool(
    {
      name: 'support:clean-deliveries',
      apply: values.apply,
      confirm: values.confirm,
      modules: [NotificationsModule, SubmissionsModule],
    },
    async ({ app, config }) => {
      // A support-wide scan across workspaces, or one named workspace: a reviewed exception.
      const scope = values.workspace
        ? systemScope(values.workspace, 'support_tool')
        : crossTenant('support_tool');
      const responses = app.get(ResponseRecords);
      const { found, removed } = await app.get(DeliveryRecords).sweepOrphans(scope, {
        apply: values.apply,
        batch,
        exists: (submissionIds) => responses.existing(scope, submissionIds),
      });
      report({
        database: config.database.name,
        workspace: values.workspace ?? 'all',
        orphanedDeliveries: found,
        removed,
        operator,
      });
    },
  );
}
