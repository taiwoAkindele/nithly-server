import { createApp } from '../app.js';
import { readConfig } from '../config/config.js';
import { Privacy } from '../modules/privacy/privacy.service.js';

/**
 * Support report: workspaces whose latest decision on the Terms and processing agreement is a
 * rejection, for follow-up. Read-only. A rejection never stops collection on its own.
 */
const main = async () => {
  const app = await createApp(readConfig());
  try {
    console.log(JSON.stringify(await app.get(Privacy).agreementRejections(), null, 2));
  } catch {
    console.error('The report failed.');
    process.exitCode = 1;
  } finally {
    await app.close();
  }
};

await main();
