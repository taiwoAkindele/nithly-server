import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { AutomationModule, AutomationUpkeep } from '../modules/automation/index.js';
import {
  ControlRefused,
  EmailControl,
  emailLimits,
  isLimitName,
  type LimitChanges,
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
  hold --reason <code>         stop its emails now; with --workflow <id>, one workflow's
  release --found <code>       start them again, saying what was wrong
  limit --daily <n|default>    its own daily limit
  checked                      looked at after a backup was restored: it may send again

For everyone:
  pause --reason <code>        stop all of these emails now
  resume --found <code>        start them again, saying what was wrong
  open | select                every workspace may send, or only the ones allowed
  limits --set <name>=<n|default>   any of the limits below; repeat --set for more
  restored                     a backup was restored: pauses, nothing from before now is emailed
                               about, and each workspace waits until it is checked
  not-restored                 it is the same database as before: emails go on
  all-checked                  every workspace was checked after a restore
  block-address | unblock-address   the address is read from standard input

Limits: ${Object.keys(emailLimits).join(', ')}`;

const { values } = parseArgs({
  options: {
    workspace: { type: 'string' },
    action: { type: 'string' },
    reason: { type: 'string' },
    daily: { type: 'string' },
    workflow: { type: 'string' },
    found: { type: 'string' },
    set: { type: 'string', multiple: true },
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
      : /^\d{1,9}$/.test(value)
        ? Number(value)
        : Number.NaN;
/** `name=value` for each limit, or null if one of them isn't. */
const limits = (pairs: readonly string[] | undefined): LimitChanges | null => {
  const changes: LimitChanges = {};
  for (const pair of pairs ?? []) {
    const [name = '', value, ...rest] = pair.split('=');
    const parsed = limit(value);
    if (!isLimitName(name) || parsed === undefined || Number.isNaN(parsed) || rest.length > 0) {
      return null;
    }
    changes[name] = parsed;
  }
  return Object.keys(changes).length > 0 ? changes : null;
};
const code = (value: string | undefined) =>
  value && /^[a-z][a-z0-9_]{0,59}$/.test(value) ? value : null;
const daily = limit(values.daily);
const reason = code(values.reason);
const found = code(values.found);
const { workspace, workflow, action, operator, reference, apply } = values;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const only = workflow ? { workflowId: workflow } : {};

const workspaceChange = (): WorkspaceChange | null => {
  switch (action) {
    case 'allow':
    case 'disallow':
    case 'checked':
      return { action };
    case 'hold':
      return reason ? { action, reason, ...only } : null;
    case 'release':
      return found ? { action, found, ...only } : null;
    case 'limit':
      return daily === undefined || daily === 0 || Number.isNaN(daily) ? null : { action, daily };
    default:
      return null;
  }
};
const platformChange = (): PlatformChange | null => {
  switch (action) {
    case 'open':
    case 'select':
    case 'restored':
    case 'not-restored':
    case 'all-checked':
      return { action };
    case 'pause':
      return reason ? { action, reason } : null;
    case 'resume':
      return found ? { action, found } : null;
    case 'limits': {
      const set = limits(values.set);
      return set && { action, set };
    }
    default:
      return null;
  }
};
const address = action === 'block-address' || action === 'unblock-address';
const forWorkspace = workspace && action ? workspaceChange() : null;
const forEveryone = !workspace && action && !address ? platformChange() : null;
const understood =
  (!action || forWorkspace || forEveryone || (address && !workspace)) &&
  (!workflow ||
    (uuid.test(workflow) && workspace && (action === 'hold' || action === 'release'))) &&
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
            // What the backup says is on, to compare with what was true before the restore.
            emailWorkflowsOn: await upkeep.emailWorkflowsOn(),
          }),
        });
      } catch (error) {
        throw error instanceof ControlRefused ? new ToolRefused(error.message) : error;
      }
    },
  );
}
