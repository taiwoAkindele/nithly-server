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
export type User = {
  _id: string;
  issuer: string;
  subject: string;
  email: string;
  emailVerifiedAt?: Date;
  firstName?: string;
  lastName?: string;
  /** The workspace the user last opened. Membership is rechecked on every read and write. */
  lastOrganizationId?: string;
  password?: PasswordCredential;
};
type Session = {
  _id: string;
  userId: string;
  expiresAt: Date;
  inviteHash?: string;
  passwordVersion?: string;
};
type PasswordReset = {
  _id: string;
  digest: string;
  expiresAt: Date;
  refreshAfter: Date;
  userId?: string;
  passwordVersion?: string;
  inviteId?: string | null;
};
type RegistrationLink = {
  _id: string;
  email: string;
  tokenHash: string;
  inviteId: string | null;
  expiresAt: Date;
  refreshAfter: Date;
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
type Membership = {
  _id: string;
  orgId: string;
  userId: string;
  role: 'owner' | 'member';
  joinedAt?: Date;
};
export type Invitation = {
  _id: string;
  orgId: string;
  email: string;
  tokenHash: string;
  responseTokenHash?: string;
  pendingResponseTokenHash?: string;
  expiresAt: Date;
};
export type InvitationRecord = {
  _id: string;
  orgId: string;
  email: string;
  state: 'pending' | 'accepted' | 'rejected' | 'cancelled';
  expiresAt: Date;
  purgeAt: Date;
  invitedBy?: string;
  sentAt?: Date;
  delivery?: 'sending' | 'sent' | 'failed';
  deliveryAttemptId?: string;
  deliveryStartedAt?: Date;
};
type RateLimit = { _id: string; count: number; expiresAt: Date };
type AuditEvent = {
  _id: string;
  scope: 'account';
  actorUserId: string;
  action: 'account.password_changed';
  resourceId: string;
  requestId: string;
  occurredAt: Date;
};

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
  get passwordResets() {
    return this.db.collection<PasswordReset>('password_codes');
  }
  get registrationLinks() {
    return this.db.collection<RegistrationLink>('registration_links');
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
  get invitationHistory() {
    return this.db.collection<InvitationRecord>('invitation_history');
  }
  get rateLimits() {
    return this.db.collection<RateLimit>('rate_limits');
  }
  get auditEvents() {
    return this.db.collection<AuditEvent>('audit_events');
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
      this.passwordResets.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.passwordResets.createIndex({ digest: 1 }),
      this.registrationLinks.createIndex({ tokenHash: 1 }, { unique: true }),
      this.registrationLinks.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.signInAttempts.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.organizations.createIndex({ createdBy: 1, operationId: 1 }, { unique: true }),
      this.memberships.createIndex({ orgId: 1, userId: 1 }, { unique: true }),
      this.memberships.createIndex({ userId: 1, orgId: 1 }),
      this.invitations.createIndex({ orgId: 1, email: 1 }, { unique: true }),
      this.invitations.createIndex({ tokenHash: 1 }, { unique: true }),
      this.invitations.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      this.invitationHistory.createIndex({ orgId: 1 }),
      this.invitationHistory.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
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
