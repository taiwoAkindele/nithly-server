import { parseArgs } from 'node:util';
import { collectionReasons, type CollectionReason } from '../core/workspaces.repository.js';
import {
  ApprovalRefused,
  Privacy,
  PrivacyModule,
  type SupportAction,
} from '../modules/privacy/index.js';
import { report, runTool, ToolRefused } from '../platform/tooling/tool.js';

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
  '--reference <ticket> --operator <staff id> [--note "<internal note, no personal data>"] ' +
  '[--apply --confirm <database>]';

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
    confirm: { type: 'string' },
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
  process.stderr.write(`${usage}\n`);
  process.exitCode = 2;
} else {
  await runTool(
    {
      name: 'support:approve-collection',
      apply,
      confirm: values.confirm,
      modules: [PrivacyModule],
    },
    async ({ app }) => {
      try {
        report(
          await app.get(Privacy).decide({
            orgId: workspace,
            action: action as SupportAction,
            reason: reason as CollectionReason,
            reference,
            operator,
            note,
            apply,
          }),
        );
      } catch (error) {
        // Its messages are fixed sentences, safe to show.
        throw error instanceof ApprovalRefused ? new ToolRefused(error.message) : error;
      }
    },
  );
}
