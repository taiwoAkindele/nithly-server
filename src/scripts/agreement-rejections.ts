import { Privacy, PrivacyModule } from '../modules/privacy/index.js';
import { report, runTool } from '../platform/tooling/tool.js';

/**
 * Support report: workspaces whose latest decision on the Terms and processing agreement is a
 * rejection, for follow-up. Read-only. A rejection never stops collection on its own.
 */
await runTool(
  {
    name: 'support:agreement-rejections',
    apply: false,
    readOnly: true,
    confirm: undefined,
    modules: [PrivacyModule],
  },
  async ({ app }) => {
    report(await app.get(Privacy).agreementRejections());
  },
);
