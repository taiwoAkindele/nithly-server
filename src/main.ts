import { createApp } from './app.js';
import { readConfig } from './config/config.js';

const main = async () => {
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    const config = readConfig();
    app = await createApp(config);
    app.enableShutdownHooks();
    await app.listen(config.PORT, config.HOST);
  } catch {
    await app?.close();
    console.error(
      'Nithly API failed to start. Check its environment, listener and marketing MongoDB replica set.',
    );
    process.exitCode = 1;
  }
};

await main();
