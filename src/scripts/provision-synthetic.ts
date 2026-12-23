import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  isSyntheticEmail,
  OrganizationsModule,
  SyntheticWorkspace,
  syntheticWorkspaceName,
} from '../modules/organizations/index.js';
import { Privacy, PrivacyModule } from '../modules/privacy/index.js';
import { report, runTool, ToolRefused } from '../platform/tooling/tool.js';

/**
 * Creates the synthetic accounts and workspace the deployed browser tests use
 * (docs/deployed-testing.md in nithly-web): a verified owner and member, one workspace named
 * "Nithly verification (synthetic)", its privacy details and default retention, and the agreements this deployment
 * publishes, accepted by the owner. Running it again changes nothing already there.
 *
 * Only addresses reserved for testing are accepted (such as owner@verify.example.test), so it can
 * never create or change a real person's account. The password comes from the environment, never
 * from the command line. It sends no email. The verified website needs a real DNS record and is
 * added by hand.
 */
const syntheticPolicyUrl = 'https://privacy.example.test/synthetic-verification';
const usage =
  'Usage: E2E_OWNER_EMAIL=<synthetic address> E2E_MEMBER_EMAIL=<synthetic address> ' +
  'E2E_PASSWORD=<15+ characters> pnpm support:provision-synthetic [--apply --confirm <database>]';

const { values } = parseArgs({
  options: {
    apply: { type: 'boolean', default: false },
    confirm: { type: 'string' },
  },
});

const owner = process.env['E2E_OWNER_EMAIL']?.trim().toLowerCase() ?? '';
const member = process.env['E2E_MEMBER_EMAIL']?.trim().toLowerCase() ?? '';
const password = process.env['E2E_PASSWORD'] ?? '';

const problem = (() => {
  if (!owner || !member || !password) {
    return usage;
  }
  if (!isSyntheticEmail(owner) || !isSyntheticEmail(member)) {
    return 'Both addresses must be on a domain reserved for testing, such as verify.example.test.';
  }
  if (owner === member) {
    return 'The owner and the member need different addresses.';
  }
  if (password.length < 15 || password.length > 128) {
    return 'E2E_PASSWORD must be 15 to 128 characters.';
  }
  return undefined;
})();

if (problem) {
  process.stderr.write(`${problem}\n`);
  process.exitCode = 2;
} else {
  await runTool(
    {
      name: 'support:provision-synthetic',
      apply: values.apply,
      confirm: values.confirm,
      modules: [OrganizationsModule, PrivacyModule],
    },
    async ({ app, config }) => {
      const people = { owner, member, password };
      const fixtures = app.get(SyntheticWorkspace);
      if (!values.apply) {
        report({ workspaceName: syntheticWorkspaceName, ...(await fixtures.plan(people)) });
        return;
      }
      const { agreements } = config;
      if (!agreements) {
        throw new ToolRefused(
          'This deployment publishes no agreements (TERMS_VERSION, DPA_VERSION): set them first.',
        );
      }
      const request = `synthetic-fixtures:${randomUUID()}`;
      const { workspaceId, ownerId } = await fixtures.ensure(people, request);

      // The owner's own steps, through the product: privacy details, then the agreements.
      const privacy = app.get(Privacy);
      let settings = await privacy.get(workspaceId, ownerId);
      // A form collects only with a privacy policy to link: a placeholder on a reserved domain.
      if (!settings.details?.privacyPolicyUrl) {
        settings = await privacy.saveDetails(
          workspaceId,
          ownerId,
          {
            controllerName: syntheticWorkspaceName,
            privacyEmail: owner,
            privacyPolicyUrl: syntheticPolicyUrl,
            revision: settings.revision,
          },
          request,
        );
      }
      if (!settings.retention) {
        settings = await privacy.saveRetention(
          workspaceId,
          ownerId,
          { ...settings.defaults, revision: settings.revision },
          request,
        );
      }
      const accepted = settings.agreements.accepted;
      if (
        accepted?.termsVersion !== agreements.termsVersion ||
        accepted.dpaVersion !== agreements.dpaVersion
      ) {
        await privacy.decideAgreements(
          workspaceId,
          ownerId,
          {
            termsVersion: agreements.termsVersion,
            dpaVersion: agreements.dpaVersion,
            decision: 'accepted',
            revision: settings.revision,
          },
          request,
        );
      }
      report({
        workspaceName: syntheticWorkspaceName,
        workspaceId,
        next: 'Add and verify the test website in this workspace by hand (docs/deployed-testing.md).',
      });
    },
  );
}
