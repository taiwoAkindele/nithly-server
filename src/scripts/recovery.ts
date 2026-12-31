import { parseArgs } from 'node:util';
import { ApiKeyRecordsModule } from '../modules/api-keys/index.js';
import { PasswordAuthModule } from '../modules/auth/index.js';
import { AutomationModule } from '../modules/automation/index.js';
import { ContactsModule } from '../modules/contacts/index.js';
import { FormCatalogModule } from '../modules/form-catalog/index.js';
import { MessagingModule } from '../modules/messaging/index.js';
import { NotificationsModule } from '../modules/notifications/index.js';
import { OrganizationsModule, TeamRecovery } from '../modules/organizations/index.js';
import { PrivacyModule } from '../modules/privacy/index.js';
import { SubmissionsModule } from '../modules/submissions/index.js';
import { Recovery, RecoveryRefused } from '../platform/safety/recovery.js';
import { SafetyModule } from '../platform/safety/safety.module.js';
import { report, runTool, ToolRefused } from '../platform/tooling/tool.js';

/**
 * Recovery after a backup replaced the database. Without --action it only reports; without
 * --apply it changes nothing. See docs/runbooks/recovery.md.
 */
const usage = `Usage: pnpm support:recovery [--incident-at <time, as 2026-12-31T10:00:00Z>]
  [--action <action> --operator <staff id> --reference <ticket> [--apply --confirm <database>]]

  begin          stop everything: before a restore, or because of one that wasn't noticed
  close          two minutes after begin and before the restore: copy the last of the old
                 database to the ledger. Without it, a restore gives access back to nobody
                 but owners, and to them only once each has been checked
  reconcile      put right what the backup brought back, going by the safety ledger
  finish         start everything again, once reconciled; customer email stays paused
                 --deletions-handled: a person has seen to the deletions that reconcile
                 listed under "unrepeated", and to any deletion_waiting in the logs of a
                 database that wasn't closed
  verify-owner   --account <user id>: support has checked who this owner is, not by email
                 alone, and they may sign in again
  not-restored   nothing was restored: start everything again
  rebind         give this database a new, empty ledger, after the old one was lost

--incident-at: when the old database was last in use, if later than the ledger says.`;

const { values } = parseArgs({
  options: {
    action: { type: 'string' },
    'incident-at': { type: 'string' },
    operator: { type: 'string' },
    reference: { type: 'string' },
    apply: { type: 'boolean', default: false },
    confirm: { type: 'string' },
    'deletions-handled': { type: 'boolean', default: false },
    account: { type: 'string' },
  },
});
const actions = [
  'begin',
  'close',
  'reconcile',
  'finish',
  'verify-owner',
  'not-restored',
  'rebind',
] as const;
const action = actions.find((name) => name === values.action);
const { operator, reference, apply, account } = values;
const incidentAt = values['incident-at'] ? new Date(values['incident-at']) : undefined;
const understood =
  (values.action === undefined || (action && operator && reference)) &&
  (action || !apply) &&
  (action === 'finish' || !values['deletions-handled']) &&
  (action === 'verify-owner') === (account !== undefined) &&
  !(incidentAt && Number.isNaN(incidentAt.getTime()));

if (!understood) {
  process.stderr.write(`${usage}\n`);
  process.exitCode = 2;
} else {
  await runTool(
    {
      name: 'support:recovery',
      apply,
      readOnly: !action,
      confirm: values.confirm,
      // Everything that has a part in putting a restored database right.
      modules: [
        SafetyModule,
        PasswordAuthModule,
        OrganizationsModule,
        ApiKeyRecordsModule,
        PrivacyModule,
        FormCatalogModule,
        AutomationModule,
        MessagingModule,
        ContactsModule,
        SubmissionsModule,
        NotificationsModule,
      ],
    },
    async ({ app }) => {
      const recovery = app.get(Recovery);
      const teams = app.get(TeamRecovery, { strict: false });
      const by = { by: operator ?? '', reference: reference ?? '' };
      const run = () => {
        switch (action) {
          case 'begin':
            return recovery.begin(by);
          case 'close':
            return recovery.close(by);
          case 'verify-owner':
            return teams.verifyOwner(by, account ?? '');
          case 'reconcile':
            return recovery.reconcile(by, incidentAt);
          case 'finish':
            return recovery.finish(by, { handled: values['deletions-handled'] });
          case 'not-restored':
            return recovery.notRestored(by);
          case 'rebind':
            return recovery.rebind(by);
          default:
            return undefined;
        }
      };
      try {
        const result = apply ? await run() : undefined;
        report({
          ...(action && { action, applied: apply }),
          ...(action === 'reconcile' && !apply && { plan: await recovery.plan(incidentAt) }),
          ...(result && { result }),
          now: {
            ...(await recovery.status(incidentAt)),
            ownersToVerify: await teams.ownersToVerify(),
          },
        });
      } catch (error) {
        throw error instanceof RecoveryRefused ? new ToolRefused(error.message) : error;
      }
    },
  );
}
