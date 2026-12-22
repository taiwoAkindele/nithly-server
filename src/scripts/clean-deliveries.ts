import { parseArgs } from 'node:util';
import { createApp } from '../app.js';
import { readConfig } from '../config/config.js';
import { DeliveriesRepository } from '../modules/notifications/deliveries.repository.js';
import { SubmissionsRepository } from '../modules/submissions/submissions.repository.js';

/**
 * Support tool: removes team email delivery records whose response no longer exists. Responses
 * deleted before deletion covered these records left them behind; they hold a team member's ID and
 * the response's ID, nothing about the respondent. Without --apply it only counts them.
 */
const usage =
  'Usage: pnpm support:clean-deliveries --operator <staff id> [--workspace <workspace id>] [--apply]';
const batch = 500;

const main = async () => {
  const { values } = parseArgs({
    options: {
      operator: { type: 'string' },
      workspace: { type: 'string' },
      apply: { type: 'boolean', default: false },
    },
  });
  if (!values.operator) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const config = readConfig();
  const app = await createApp(config);
  try {
    const deliveries = app.get(DeliveriesRepository).notificationDeliveries;
    const submissions = app.get(SubmissionsRepository).submissions;
    const scope = values.workspace ? { orgId: values.workspace } : {};
    let found = 0;
    let removed = 0;
    let after = '';
    for (;;) {
      // Delivery IDs in order, a batch at a time, so the scan is bounded and resumable.
      const page = await deliveries
        .find(
          { ...scope, _id: { $gt: after } },
          { projection: { _id: 1, submissionId: 1 }, sort: { _id: 1 }, limit: batch },
        )
        .toArray();
      if (page.length === 0) {
        break;
      }
      after = page.at(-1)?._id ?? after;
      const ids = [...new Set(page.map(({ submissionId }) => submissionId))];
      const existing = new Set(
        (await submissions.find({ _id: { $in: ids } }, { projection: { _id: 1 } }).toArray()).map(
          ({ _id }) => _id,
        ),
      );
      const orphans = page.filter(({ submissionId }) => !existing.has(submissionId));
      found += orphans.length;
      if (values.apply && orphans.length > 0) {
        // Deleted only if the response is still missing at this moment.
        for (const orphan of orphans) {
          if (
            !(await submissions.findOne({ _id: orphan.submissionId }, { projection: { _id: 1 } }))
          ) {
            removed += (await deliveries.deleteOne({ _id: orphan._id })).deletedCount;
          }
        }
      }
    }
    console.log(
      JSON.stringify(
        {
          database: config.MONGODB_DATABASE,
          workspace: values.workspace ?? 'all',
          orphanedDeliveries: found,
          removed,
          operator: values.operator,
        },
        null,
        2,
      ),
    );
    if (!values.apply) {
      console.log('Dry run: nothing changed. Run again with --apply to remove these records.');
    }
  } catch {
    console.error('Clean-up failed.');
    process.exitCode = 1;
  } finally {
    await app.close();
  }
};

await main();
