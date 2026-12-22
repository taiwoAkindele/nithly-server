import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Database } from '../database/database.js';

export type Organization = {
  _id: string;
  name: string;
  createdBy: string;
  operationId: string;
  createdAt: Date;
  seatLimit?: number;
  seatRevision?: number;
  /** A workspace-specific override of DEFAULT_WORKSPACE_WEBSITES. */
  websiteLimit?: number;
  /** Raised by every write that counts websites against the limit, so they serialize. */
  websiteRevision?: number;
  /**
   * Nithly's approval to take real responses, given by support (pnpm support:approve-collection).
   * Absent: production intake stays closed, whatever else is ready.
   */
  collectionApproval?: { approvedAt: Date; operator: string; reference: string };
  /** Written by every production intake and every change of approval, so they serialize. */
  intakeSequence?: number;
};
export type Membership = {
  _id: string;
  orgId: string;
  userId: string;
  role: 'owner' | 'member';
  joinedAt?: Date;
  /** Raised by every permission-checked write, so a concurrent role change or removal conflicts. */
  accessRevision?: number;
};

/** Owns `organizations`, `memberships`: their documents and indexes. */
@Injectable()
export class WorkspacesRepository implements OnModuleInit {
  constructor(private readonly database: Database) {}

  get organizations() {
    return this.database.collection<Organization>('organizations');
  }
  get memberships() {
    return this.database.collection<Membership>('memberships');
  }

  /**
   * Declares the indexes on startup. Keep each definition exactly as it is: MongoDB refuses a
   * changed definition under the same name, and creates a second index under a new one.
   */
  async onModuleInit() {
    await this.database.connect();
    await Promise.all([
      this.organizations.createIndex({ createdBy: 1, operationId: 1 }, { unique: true }),
      this.memberships.createIndex({ orgId: 1, userId: 1 }, { unique: true }),
      this.memberships.createIndex({ userId: 1, orgId: 1 }),
    ]);
  }
}
