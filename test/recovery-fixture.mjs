import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createApp } from '../dist/app.js';
import { CONFIG } from '../dist/config/config.js';
import { Logger } from '../dist/platform/logging/logger.js';
import { Continuity } from '../dist/platform/safety/continuity.js';
import { LedgerCopy } from '../dist/platform/safety/ledger-copy.js';
import { LedgerRepository } from '../dist/platform/safety/ledger.repository.js';
import { Recovery } from '../dist/platform/safety/recovery.js';
import { startEmail } from './email-fixture.mjs';

export const by = { by: 'synthetic-operator', reference: 'TEST-1' };
export const hour = 3_600_000;
export const ledgerSecret = 'ef'.repeat(32);

/**
 * A server whose database can be put back to an earlier state, for real: every collection is read
 * out and written back later. Each test has a database and a ledger of its own.
 */
export const startRecovery = async (context, environment = {}) => {
  const name = `nithly_marketing_test_recovery_${randomUUID().slice(0, 8)}`;
  const client = await new MongoClient(process.env.MONGODB_URI).connect();
  const main = client.db(name);
  const ledger = client.db(`${name}_ledger`);
  context.after(async () => {
    await main.dropDatabase();
    await ledger.dropDatabase();
    await client.close();
  });
  const kit = await startEmail(context, {
    MONGODB_DATABASE: name,
    LEDGER_MONGODB_DATABASE: `${name}_ledger`,
    LEDGER_SECRET: ledgerSecret,
    ...environment,
  });
  const { app } = kit;
  const tick = async (on = app) => {
    await on.get(Continuity).look();
    await on.get(LedgerCopy).copy();
  };
  const backup = async () => {
    const collections = (await main.listCollections({}, { nameOnly: true }).toArray()).map(
      (collection) => collection.name,
    );
    const kept = await Promise.all(
      collections.map(async (collection) => [
        collection,
        await main.collection(collection).find({}).toArray(),
      ]),
    );
    return async () => {
      for (const { name: collection } of await main.listCollections().toArray()) {
        await main.collection(collection).deleteMany({});
      }
      for (const [collection, documents] of kept) {
        if (documents.length > 0) {
          await main.collection(collection).insertMany(documents);
        }
      }
    };
  };
  /** Another server of the same deployment, as a restart makes one. */
  const restart = async (changes = {}) => {
    const config = app.get(CONFIG);
    const next = await createApp(
      { ...config, safety: { ...config.safety, ...changes } },
      { logger: new Logger('silent', () => {}) },
    );
    context.after(() => next.close());
    return next;
  };
  /**
   * The old database is stopped and closed, as the runbook says to before a planned restore, with
   * the support tool: a process of its own. The servers find out by themselves.
   */
  const close = async () => {
    const recovery = (await restart()).get(Recovery);
    await recovery.begin(by, new Date(Date.now() - 3 * 60_000));
    await recovery.close(by);
  };
  /** The ledger stops answering, for one server, until the returned function is called. */
  const cutLedger = (on = app) => {
    const repository = on.get(LedgerRepository);
    Object.defineProperty(repository, 'db', {
      configurable: true,
      get: () => {
        throw new Error('Synthetic: the ledger doesn’t answer.');
      },
    });
    return () => delete repository.db;
  };
  return { ...kit, main, ledger, tick, backup, restart, close, cutLedger, name };
};
