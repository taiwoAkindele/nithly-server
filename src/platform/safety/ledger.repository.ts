import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { MongoClient } from 'mongodb';
import { type Config, CONFIG } from '../../config/config.js';
import { clientOptions } from '../../database/database.js';
import type { RecoveryLock } from './safety.repository.js';

/** The deployment a ledger belongs to, as its database last was. One document. */
export type LedgerDeployment = {
  _id: 'deployment';
  databaseId: string;
  beat: number;
  beatAt: Date;
  /** Everything that happened from here on is in the ledger… */
  coveredFrom: Date;
  /** …up to here. */
  copiedThrough: Date;
  /** How long facts have been kept. A longer period than before covers only what comes after. */
  retentionDays?: number;
  /** Every deletion from here on is in the ledger, record by record. */
  deletionsFrom?: Date;
  /** The same for marketing opt-outs. Missing while they aren't kept. */
  optOutsFrom?: Date;
  /** Which secrets the opt-outs were written under, and when each last was, by `ledgerKeyId`. */
  optOutKeys?: Record<string, Date>;
  /** The latest facts are compared with the database from here on: a recovery came before. */
  comparedFrom?: Date;
  recovery?: RecoveryLock;
  /**
   * The database was stopped, nothing could change in it any more, and everything in it was
   * copied by this time. Only then is it certain that the ledger knows all a backup forgets.
   */
  closedAt?: Date;
};

/**
 * Something the main database would forget if an earlier backup replaced it. Identifiers, codes
 * and times; for people who opted out, the same keyed digest the main database holds, which is
 * still personal data: see docs/privacy-operations.md.
 */
export type LedgerFact = {
  _id: string;
  kind: string;
  orgId?: string;
  at: Date;
  data: Record<string, unknown>;
  /**
   * Written before its change was stored, and removed once the change itself has been copied, or
   * never came: a server that stops in between can't lose it. A recovery goes by it either way.
   */
  ahead?: Date;
  purgeAt: Date;
};

const collections = { deployments: 'ledger_deployment', facts: 'ledger_facts' } as const;

/**
 * The safety ledger: a second database, on a cluster that no restore of the first one touches.
 * Forms, contacts and the dashboard don't need it to answer. While it doesn't, a deletion is
 * recorded but not confirmed, and customer email that was never checked against it waits.
 */
@Injectable()
export class LedgerRepository implements OnModuleDestroy {
  private readonly client: MongoClient | undefined;
  private prepared: Promise<void> | undefined;

  constructor(@Inject(CONFIG) private readonly config: Config) {
    const { ledger } = config.safety;
    this.client =
      ledger &&
      new MongoClient(ledger.uri, {
        ...clientOptions({ database: ledger }, 'nithly-ledger'),
        serverSelectionTimeoutMS: 3_000,
        socketTimeoutMS: 10_000,
        // A shared free cluster is enough, and has few connections to give.
        maxPoolSize: 3,
        writeConcern: { w: 'majority' },
      });
  }

  get configured() {
    return this.client !== undefined;
  }

  private get db() {
    if (!this.client) {
      throw new Error('No ledger is configured.');
    }
    return this.client.db(this.config.safety.ledger?.name);
  }

  get deployments() {
    return this.db.collection<LedgerDeployment>(collections.deployments);
  }
  get facts() {
    return this.db.collection<LedgerFact>(collections.facts);
  }

  /** Its indexes. They belong here: the ledger has no migrations, and outlives the main database. */
  prepare() {
    this.prepared ??= (async () => {
      await this.facts.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 });
      await this.facts.createIndex({ kind: 1, at: 1 });
      await this.facts.createIndex(
        { ahead: 1 },
        { partialFilterExpression: { ahead: { $exists: true } } },
      );
    })().catch((error: unknown) => {
      this.prepared = undefined;
      throw error;
    });
    return this.prepared;
  }

  async onModuleDestroy() {
    await this.client?.close();
  }
}
