import { parseArgs } from 'node:util';
import { JobHealth } from '../platform/jobs/job-health.js';
import { JobQueue } from '../platform/jobs/job-queue.js';
import { JobsModule } from '../platform/jobs/jobs.module.js';
import { report, runTool } from '../platform/tooling/tool.js';

/**
 * Support tool: the state of background jobs, what is running or failed and why, and a way to run
 * failed ones again once their cause is fixed. Without --retry-failed it only reads.
 */
const usage =
  'Usage: pnpm support:jobs [--details] [--type <job type>] ' +
  '[--retry-failed <job type>] [--job <job ID>] [--limit <1-10000>] [--apply --confirm <database>]';

const { values } = parseArgs({
  options: {
    details: { type: 'boolean', default: false },
    type: { type: 'string' },
    'retry-failed': { type: 'string' },
    job: { type: 'string' },
    limit: { type: 'string', default: '1000' },
    apply: { type: 'boolean', default: false },
    confirm: { type: 'string' },
  },
});
const limit = Number(values.limit);
const type = values['retry-failed'];
const misused =
  !Number.isInteger(limit) ||
  limit < 1 ||
  limit > 10_000 ||
  ((values.apply || values.job !== undefined) && !type) ||
  (values.type !== undefined && !values.details);
if (misused) {
  process.stderr.write(`${usage}\n`);
  process.exitCode = 2;
} else {
  await runTool(
    {
      name: 'support:jobs',
      apply: values.apply,
      readOnly: !type,
      confirm: values.confirm,
      modules: [JobsModule],
    },
    async ({ app, config }) => {
      const retried =
        type && values.apply
          ? await app.get(JobQueue).retryFailed(type, limit, values.job)
          : undefined;
      report({
        database: config.database.name,
        jobs: await app.get(JobHealth).read(),
        ...(values.details && { details: await app.get(JobHealth).details(values.type) }),
        ...(type && { retry: { type, limit, queued: retried ?? 0 } }),
      });
    },
  );
}
