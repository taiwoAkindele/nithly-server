import { parseArgs } from 'node:util';
import { Privacy, PrivacyModule } from '../modules/privacy/index.js';
import { report, runTool } from '../platform/tooling/tool.js';

/**
 * One-off move from support approval to self-service activation. Approval records and audit events
 * stay. Workspaces whose approval support last withdrew become suspended. Without --apply it only
 * reports. Run it once per deployment, with the owner's approval.
 */
const usage =
  'Usage: pnpm support:migrate-collection --operator <staff id> [--apply --confirm <database>]';

const { values } = parseArgs({
  options: {
    operator: { type: 'string' },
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
      name: 'support:migrate-collection',
      apply: values.apply,
      confirm: values.confirm,
      modules: [PrivacyModule],
    },
    async ({ app, config }) => {
      const result = await app.get(Privacy).migrate({ operator, apply: values.apply });
      report({ database: config.database.name, ...result });
    },
  );
}
