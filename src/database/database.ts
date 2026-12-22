import {
  Global,
  Inject,
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { MongoClient, MongoServerError, type ClientSession, type Db, type Document } from 'mongodb';
import { type Config, CONFIG } from '../config/config.js';

export const duplicateKey = (error: unknown) =>
  error instanceof MongoServerError && error.code === 11000;

/** A duplicate-key error raised by one named unique index. */
export const duplicateOn = (error: unknown, index: string) =>
  duplicateKey(error) && (error as MongoServerError).message.includes(`index: ${index} `);

/**
 * The MongoDB connection and transactions. Each collection belongs to one module's repository,
 * which declares its indexes; nothing here knows about documents.
 */
@Injectable()
export class Database implements OnModuleInit, OnModuleDestroy {
  private readonly client: MongoClient;
  private readonly db: Db;
  private connecting: Promise<void> | undefined;

  constructor(@Inject(CONFIG) config: Config) {
    this.client = new MongoClient(config.MONGODB_URI, {
      ...(config.production
        ? {
            tls: true,
            tlsInsecure: false,
            tlsAllowInvalidCertificates: false,
            tlsAllowInvalidHostnames: false,
          }
        : {}),
      serverSelectionTimeoutMS: 5_000,
      appName: 'nithly-marketing',
    });
    this.db = this.client.db(config.MONGODB_DATABASE);
  }

  /**
   * Connects once and checks for a replica set. Repositories wait for it before declaring their
   * indexes, whichever module starts first.
   */
  connect() {
    this.connecting ??= (async () => {
      await this.client.connect();
      const topology = await this.db.command({ hello: 1 });
      if (typeof topology.setName !== 'string') {
        throw new Error('A MongoDB replica set is required.');
      }
    })();
    return this.connecting;
  }

  /** One collection, for the repository that owns it. */
  collection<T extends Document>(name: string) {
    return this.db.collection<T>(name);
  }

  async onModuleInit() {
    await this.connect();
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

@Global()
@Module({ providers: [Database], exports: [Database] })
export class DatabaseModule {}
