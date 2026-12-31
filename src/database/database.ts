import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import {
  MongoClient,
  MongoServerError,
  type ClientSession,
  type Db,
  type Document,
  type MongoClientOptions,
} from 'mongodb';
import { type Config, CONFIG } from '../config/config.js';

export const duplicateKey = (error: unknown) =>
  error instanceof MongoServerError && error.code === 11000;

/** A duplicate-key error raised by one named unique index. */
export const duplicateOn = (error: unknown, index: string) =>
  duplicateKey(error) && (error as MongoServerError).message.includes(`index: ${index} `);

/** Transactions need a replica set; a standalone server is refused at startup. */
export class ReplicaSetRequired extends Error {
  constructor() {
    super('A MongoDB replica set is required.');
    this.name = 'ReplicaSetRequired';
  }
}

/**
 * The driver's options for the configured connection: TLS verified wherever it's required. The
 * driver refuses `tlsInsecure` alongside the two settings it abbreviates, so only those are given.
 */
export const clientOptions = (
  config: { database: Pick<Config['database'], 'tls'> },
  appName: string,
): MongoClientOptions => ({
  ...(config.database.tls
    ? {
        tls: true,
        tlsAllowInvalidCertificates: false,
        tlsAllowInvalidHostnames: false,
      }
    : {}),
  serverSelectionTimeoutMS: 5_000,
  appName,
});

/**
 * The MongoDB connection and transactions. Each collection belongs to one module's repository;
 * nothing here knows about documents. Startup (connect, then migrations) is in `DatabaseStartup`.
 */
@Injectable()
export class Database implements OnModuleDestroy {
  private readonly client: MongoClient;
  readonly db: Db;
  private connecting: Promise<void> | undefined;

  constructor(@Inject(CONFIG) config: Config) {
    this.client = new MongoClient(config.database.uri, clientOptions(config, 'nithly'));
    this.db = this.client.db(config.database.name);
  }

  /** Connects once and checks for a replica set. */
  connect() {
    this.connecting ??= (async () => {
      await this.client.connect();
      const topology = await this.db.command({ hello: 1 });
      if (typeof topology.setName !== 'string') {
        throw new ReplicaSetRequired();
      }
    })();
    return this.connecting;
  }

  /** One collection, for the repository that owns it. */
  collection<T extends Document>(name: string) {
    return this.db.collection<T>(name);
  }

  async transaction<T>(operation: (session: ClientSession) => Promise<T>): Promise<T> {
    return this.client.withSession((session) =>
      session.withTransaction(() => operation(session), {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
      }),
    );
  }

  async onModuleDestroy() {
    await this.client.close();
  }

  async ping() {
    await this.db.command({ ping: 1 });
  }
}
