import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { CollectionHold } from '@nithly/contracts';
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
   * History only: support's approval from before self-service activation (support:approve-collection
   * once set it). Kept as it was; eligibility no longer reads it.
   */
  collectionApproval?: { approvedAt: Date; operator: string; reference: string };
  /** A support hold on real data collection: under review, rejected or suspended. */
  collectionHold?: {
    status: CollectionHold;
    reason: CollectionReason;
    at: Date;
    operator: string;
    reference: string;
    /** Internal, for support only; never shown to the workspace. */
    note?: string;
  };
  /** Every support decision on collection, newest last, the last 100 kept. Codes and IDs only. */
  collectionDecisions?: CollectionDecision[];
  /** Written by every production intake and every change of approval, so they serialize. */
  intakeSequence?: number;
};
/** Why support placed, changed or lifted a hold. */
export const collectionReasons = [
  'reported_abuse',
  'suspicious_activity',
  'policy_violation',
  'prohibited_data',
  'support_flag',
  'resolved',
  'migrated_revocation',
  'other',
] as const;
export type CollectionReason = (typeof collectionReasons)[number];
export type CollectionAction = 'flag' | 'approve' | 'reject' | 'suspend' | 'restore' | 'migrate';
export type CollectionDecision = {
  action: CollectionAction;
  from: CollectionHold | null;
  to: CollectionHold | null;
  reason: CollectionReason;
  at: Date;
  operator: string;
  reference: string;
  note?: string;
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
