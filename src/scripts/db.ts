import { parseArgs } from 'node:util';
import { DatabaseStartup } from '../database/database.module.js';
import { report, runTool } from '../platform/tooling/tool.js';

/**
 * Migration commands. The application applies ordinary migrations itself at startup; these show
 * where a database stands and apply migrations ahead of a deployment, or destructive ones, which
 * never run at startup. See docs/runbooks/migrations.md.
 *
 *   pnpm db:status
 *   pnpm db:migrate [--destructive] [--apply --confirm <database>]
 */
const usage =
  'Usage: pnpm db:status | pnpm db:migrate [--destructive] [--apply --confirm <database>]';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    apply: { type: 'boolean', default: false },
    destructive: { type: 'boolean', default: false },
    confirm: { type: 'string' },
  },
});
const [command] = positionals;

if (command === 'status') {
  await runTool(
    { name: 'db:status', apply: false, readOnly: true, confirm: undefined, schema: 'inspect' },
    async ({ app }) => {
      const status = await app.get(DatabaseStartup).runner().status();
      report({
        applied: status.applied.map(({ _id, finishedAt }) => ({ id: _id, finishedAt })),
        pending: status.pending.map(({ id, destructive }) => ({
          id,
          destructive: destructive === true,
        })),
        failed: status.failed.map(({ _id, failure, attempts }) => ({ id: _id, failure, attempts })),
        newerThanThisVersion: status.unknown.map(({ _id }) => _id),
        lock: status.lock && { expiresAt: status.lock.expiresAt },
      });
    },
  );
} else if (command === 'migrate') {
  await runTool(
    { name: 'db:migrate', apply: values.apply, confirm: values.confirm, schema: 'inspect' },
    async ({ app }) => {
      const runner = app.get(DatabaseStartup).runner();
      if (!values.apply) {
        const plan = await runner.plan();
        report({
          wouldApply: plan.filter((step) => values.destructive || !step.destructive),
          needsDestructive: values.destructive ? [] : plan.filter((step) => step.destructive),
        });
        return;
      }
      report(await runner.migrate({ destructive: values.destructive }));
    },
  );
} else {
  process.stderr.write(`${usage}\n`);
  process.exitCode = 2;
}
