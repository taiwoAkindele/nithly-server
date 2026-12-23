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
  /** The last versions of the Terms and processing agreement accepted: eligibility rests on it. */
  agreementsAccepted?: AgreementDecisionRecord;
  /** Every decision on every version, accepted or rejected, oldest first (the last 200 kept). */
  agreementDecisions?: AgreementDecisionRecord[];
};

/** An owner's decision on one published pair of agreements. */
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
