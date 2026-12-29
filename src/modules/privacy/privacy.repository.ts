import { Injectable } from '@nestjs/common';
import type { WorkspacePrivacy } from '@nithly/contracts';
import { Database } from '../../database/database.js';
import { type Scope, tenant } from '../../database/tenant-collection.js';

export type PrivacySettings = WorkspacePrivacy & {
  _id: string;
  orgId: string;
  revision: number;
  updatedBy: string;
  updatedAt: Date;
  /** Written by every production intake, so a change to these settings conflicts with it. */
  intakeSequence?: number;
  /** Written by every save, so two saves serialize. */
  lockSequence?: number;
  /** How long analytics keeps page views and visits; the product defaults until saved. */
  analyticsRetention?: { pageViewDays: number; sessionDays: number };
  /** Days without activity after which contacts are deleted. Missing: kept until deleted. */
  contactRetentionDays?: number;
  /**
   * History only: agreement decisions recorded before legal agreements moved to business
   * onboarding (2026-12-26). Kept as they are; nothing reads or writes them now.
   */
  agreementsAccepted?: AgreementDecisionRecord;
  agreementDecisions?: AgreementDecisionRecord[];
};

/** History only: an owner's decision on one published pair of agreements. */
export type AgreementDecisionRecord = {
  termsVersion: string;
  dpaVersion: string;
  decision: 'accepted' | 'rejected';
  at: Date;
  by: string;
};

/** Owns `privacy_settings`: their documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class PrivacyRepository {
  constructor(private readonly database: Database) {}

  privacySettings(scope: Scope) {
    return tenant(this.database.collection<PrivacySettings>('privacy_settings'), scope);
  }
}
