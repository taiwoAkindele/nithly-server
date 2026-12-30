import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { AutomationModule, AutomationUpkeep } from '../modules/automation/index.js';
import {
  ControlRefused,
  EmailControl,
  MessagingModule,
  type PlatformChange,
  type WorkspaceChange,
} from '../modules/messaging/index.js';
import { report, runTool, ToolRefused } from '../platform/tooling/tool.js';

/**
 * Support's controls over email from businesses to the people who respond to them. They apply at
 * once, without a deployment. Without --action it only reports; without --apply it changes
 * nothing. See docs/runbooks/customer-email.md.
 */
const usage = `Usage: pnpm support:email-sending [--workspace <workspace id>]
  [--action <action> --operator <staff id> --reference <ticket> [--apply --confirm <database>]]

For one workspace (--workspace):
  allow | disallow             whether it may send
  hold --reason <code>         stop its emails now
  release                      lift a hold
  limit --daily <n|default>    its own daily limit

For everyone:
  pause --reason <code>        stop all of these emails now
  resume                       start them again
  open | select                every workspace may send, or only the ones allowed
  limits [--daily <n|default>] [--monthly <n|default>] [--workspace-daily <n|default>]
  restored                     run first after restoring a backup: pauses, and nothing from
                               before now is emailed about
  block-address | unblock-address   the address is read from standard input`;

const { values } = parseArgs({
  options: {
    workspace: { type: 'string' },
    action: { type: 'string' },
    reason: { type: 'string' },
    daily: { type: 'string' },
    monthly: { type: 'string' },
    'workspace-daily': { type: 'string' },
    operator: { type: 'string' },
    reference: { type: 'string' },
    apply: { type: 'boolean', default: false },
    confirm: { type: 'string' },
  },
});

/** Undefined: not given. Null: back to the default. NaN: not a limit. */
const limit = (value: string | undefined) =>
  value === undefined
    ? undefined
    : value === 'default'
      ? null
      : /^[1-9]\d{0,7}$/.test(value)
        ? Number(value)
        : Number.NaN;
const daily = limit(values.daily);
const monthly = limit(values.monthly);
const workspaceDaily = limit(values['workspace-daily']);
const reason = values.reason && /^[a-z][a-z0-9_]{0,59}$/.test(values.reason) ? values.reason : null;
const { workspace, action, operator, reference, apply } = values;

const workspaceChange = (): WorkspaceChange | null => {
  switch (action) {
    case 'allow':
    case 'disallow':
    case 'release':
      return { action };
    case 'hold':
      return reason ? { action, reason } : null;
    case 'limit':
      return daily === undefined ? null : { action, daily };
    default:
      return null;
  }
};
const platformChange = (): PlatformChange | null => {
  switch (action) {
    case 'open':
    case 'select':
    case 'resume':
    case 'restored':
      return { action };
    case 'pause':
      return reason ? { action, reason } : null;
    case 'limits':
      return daily === undefined && monthly === undefined && workspaceDaily === undefined
        ? null
        : {
            action,
            ...(daily !== undefined && { daily }),
            ...(monthly !== undefined && { monthly }),
            ...(workspaceDaily !== undefined && { workspace: workspaceDaily }),
          };
    default:
      return null;
  }
};
const address = action === 'block-address' || action === 'unblock-address';
const forWorkspace = workspace && action ? workspaceChange() : null;
const forEveryone = !workspace && action && !address ? platformChange() : null;
const understood =
  (!action || forWorkspace || forEveryone || (address && !workspace)) &&
  ![daily, monthly, workspaceDaily].some(Number.isNaN) &&
  (!action || (operator && reference));

if (!understood) {
  process.stderr.write(`${usage}\n`);
  process.exitCode = 2;
} else {
  await runTool(
    {
      name: 'support:email-sending',
      apply,
      readOnly: !action,
      confirm: values.confirm,
      modules: [MessagingModule, AutomationModule],
    },
    async ({ app, config }) => {
      const control = app.get(EmailControl);
      const upkeep = app.get(AutomationUpkeep);
      const by = { by: operator ?? '', reference: reference ?? '' };
      try {
        if (address) {
          if (config.customerEmail.secrets.length === 0) {
            throw new ToolRefused('Set CUSTOMER_EMAIL_SECRET as on the server, then try again.');
          }
          const email = (await text(process.stdin)).trim().toLowerCase();
          if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
            throw new ToolRefused('Send one address on standard input.');
          }
          if (apply) {
            await control.block(email, action === 'block-address', by);
          }
          report({ action, applied: apply });
          return;
        }
        if (apply && workspace && forWorkspace) {
          await control.changeWorkspace(workspace, forWorkspace, by);
        }
        if (apply && forEveryone) {
          await control.changePlatform(forEveryone, by, (before) => upkeep.emailsWaiting(before));
        }
        const now = workspace ? await control.workspace(workspace) : await control.overview();
        const restoredAt = 'settings' in now ? now.settings.restoredAt : undefined;
        report({
          ...(action && { action, applied: apply }),
          now,
          ...(restoredAt && {
            waitingFromBeforeRestore: await upkeep.emailsWaiting(restoredAt),
          }),
        });
      } catch (error) {
        throw error instanceof ControlRefused ? new ToolRefused(error.message) : error;
      }
    },
  );
}
