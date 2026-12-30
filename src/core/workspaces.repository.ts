import { Injectable } from '@nestjs/common';
import type {
  AutomationPermission,
  CampaignPermission,
  CollectionHold,
  ContactPermission,
  Currency,
  Role,
} from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import { Database } from '../database/database.js';
import { type Scope, tenant } from '../database/tenant-collection.js';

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
  /** The IANA time zone reports count days in. Missing: `defaultReportingTimeZone`. */
  reportingTimeZone?: string;
  /**
   * What money is planned and recorded in, with the digits it had when it was chosen. Missing
   * until someone chooses one: Nithly never assumes it.
   */
  currency?: Currency;
  /** A workspace-specific daily analytics quota for production, set by support. */
  analyticsDailyEvents?: number;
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
  /**
   * An administrator is stored as a member with this mark, so a version of the server from before
   * administrators existed (during a deployment, or after a rollback) treats them as a member
   * rather than failing. Read the role with `roleOf`, never from `role` alone.
   */
  administrator?: true;
  /** The person's own contact access. Missing: their role's. */
  contactAccess?: ContactPermission[];
  /** The person's own campaign access. Missing: their role's. */
  campaignAccess?: CampaignPermission[];
  /** The person's own automation access. Missing: their role's. */
  automationAccess?: AutomationPermission[];
  joinedAt?: Date;
  /** Raised by every permission-checked write, so a concurrent role change or removal conflicts. */
  accessRevision?: number;
};

/** The part of a membership that decides what someone may do. */
export type MemberAccess = Pick<
  Membership,
  'role' | 'administrator' | 'contactAccess' | 'campaignAccess' | 'automationAccess'
>;

export const roleOf = ({
  role,
  administrator,
}: Pick<Membership, 'role' | 'administrator'>): Role =>
  role === 'member' && administrator ? 'administrator' : role;

/** Owns `organizations`, `memberships`: their documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class WorkspacesRepository {
  constructor(private readonly database: Database) {}

  organizations(scope: Scope) {
    return tenant(this.database.collection<Organization>('organizations'), scope, '_id');
  }
  memberships(scope: Scope) {
    return tenant(this.database.collection<Membership>('memberships'), scope);
  }

  /**
   * The access check's own read: one person's membership of one workspace, before any scope
   * exists. AccessService is its only caller; everything else goes through a scope.
   */
  findMembership(orgId: string, userId: string, session?: ClientSession) {
    return this.membershipCollection.findOne({ orgId, userId }, session ? { session } : {});
  }

  /** As findMembership, writing the membership in the transaction so stale authority conflicts. */
  lockMembership(orgId: string, userId: string, session: ClientSession) {
    return this.membershipCollection.findOneAndUpdate(
      { orgId, userId },
      { $inc: { accessRevision: 1 } },
      { session, returnDocument: 'after' },
    );
  }

  private get membershipCollection() {
    return this.database.collection<Membership>('memberships');
  }
}
