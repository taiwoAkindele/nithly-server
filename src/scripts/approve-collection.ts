import { parseArgs } from 'node:util';
import { createApp } from '../app.js';
import { readConfig } from '../config/config.js';
import { collectionReasons, type CollectionReason } from '../core/workspaces.repository.js';
import {
  ApprovalRefused,
  Privacy,
  type SupportAction,
} from '../modules/privacy/privacy.service.js';

/**
 * Support tool for exceptional cases. Workspaces activate themselves once their requirements are
 * met; this flags one for review, approves or rejects a review, suspends or restores collection,
 * always with a reason. No action here satisfies a missing requirement. Without --apply it only
 * reports what would change. See docs/runbooks/collection.md.
 */
const actions: readonly SupportAction[] = ['flag', 'approve', 'reject', 'suspend', 'restore'];
const usage =
  'Usage: pnpm support:approve-collection --workspace <workspace id> ' +
  `--action <${actions.join('|')}> --reason <${collectionReasons.join('|')}> ` +
  '--reference <ticket> --operator <staff id> [--note "<internal note, no personal data>"] [--apply]';

const main = async () => {
  const { values } = parseArgs({
    options: {
      workspace: { type: 'string' },
      action: { type: 'string' },
      reason: { type: 'string' },
      reference: { type: 'string' },
      operator: { type: 'string' },
      note: { type: 'string' },
      // The earlier way to withdraw approval: now a suspension.
      revoke: { type: 'boolean', default: false },
      apply: { type: 'boolean', default: false },
    },
  });
  const action = values.revoke ? 'suspend' : values.action;
  const { workspace, reason, reference, operator, note, apply } = values;
  if (
    !workspace ||
    !reference ||
    !operator ||
    !actions.includes(action as SupportAction) ||
    !collectionReasons.includes(reason as CollectionReason)
  ) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const app = await createApp(readConfig());
  try {
    const result = await app.get(Privacy).decide({
      orgId: workspace,
      action: action as SupportAction,
      reason: reason as CollectionReason,
      reference,
      operator,
      note,
      apply,
    });
    console.log(JSON.stringify(result, null, 2));
    if (!apply) {
      console.log('Dry run: nothing changed. Run again with --apply to make this change.');
    }
  } catch (error) {
    console.error(error instanceof ApprovalRefused ? error.message : 'The change failed.');
    process.exitCode = 1;
  } finally {
    await app.close();
  }
};

await main();
