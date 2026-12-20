import {
  Global,
  Inject,
  Injectable,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { MongoClient, MongoServerError, type ClientSession, type Db } from 'mongodb';
import { CONFIG, type Config } from './config.js';

export type PasswordCredential = { salt: string; digest: string; version: string };
type User = {
  _id: string;
  issuer: string;
  subject: string;
  email: string;
  password?: PasswordCredential;
};
type Session = {
  _id: string;
  userId: string;
  expiresAt: Date;
  inviteHash?: string;
  passwordVersion?: string;
};
type PasswordCode = {
  _id: string;
  digest: string;
  attempts: number;
  expiresAt: Date;
  refreshAfter: Date;
  passwordVersion?: string;
};
type SignInAttempt = {
  _id: string;
  binding: string;
  verifier: string;
  nonce: string;
  expiresAt: Date;
  inviteHash?: string;
};
type Organization = {
  _id: string;
  name: string;
  createdBy: string;
  operationId: string;
  createdAt: Date;
  seatLimit?: number;
  seatRevision?: number;
};
type Membership = { _id: string; orgId: string; userId: string; role: 'owner' | 'member' };
type Invitation = { _id: string; orgId: string; email: string; tokenHash: string; expiresAt: Date };
type RateLimit = { _id: string; count: number; expiresAt: Date };

export const duplicateKey = (error: unknown) =>
  error instanceof MongoServerError && error.code === 11000;

@Injectable()
export class Database implements OnModuleInit, OnModuleDestroy {
  private readonly client: MongoClient;
  private readonly db: Db;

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

  get users() {
    return this.db.collection<User>('users');
  }
  get sessions() {
    return this.db.collection<Session>('sessions');
  }
  get passwordCodes() {
    return this.db.collection<PasswordCode>('password_codes');
  }
  get signInAttempts() {
    return this.db.collection<SignInAttempt>('sign_in_attempts');
  }
  get organizations() {
    return this.db.collection<Organization>('organizations');
  }
  get memberships() {
    return this.db.collection<Membership>('memberships');
  }
  get invitations() {
    return this.db.collection<Invitation>('invitations');
  }
  get rateLimits() {
    return this.db.collection<RateLimit>('rate_limits');
  }

  async onModuleInit() {
    await this.client.connect();
    const topology = await this.db.command({ hello: 1 });
    if (typeof topology.setName !== 'string') {
      throw new Error('A MongoDB replica set is required.');
    }
    await Promise.all([
      this.users.createIndex({ issuer: 1, subject: 1 }, { unique: true }),
      this.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.sessions.createIndex({ userId: 1 }),
      this.passwordCodes.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.signInAttempts.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.organizations.createIndex({ createdBy: 1, operationId: 1 }, { unique: true }),
      this.memberships.createIndex({ orgId: 1, userId: 1 }, { unique: true }),
      this.memberships.createIndex({ userId: 1, orgId: 1 }),
      this.invitations.createIndex({ orgId: 1, email: 1 }, { unique: true }),
      this.invitations.createIndex({ tokenHash: 1 }, { unique: true }),
      this.invitations.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.rateLimits.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ]);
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
