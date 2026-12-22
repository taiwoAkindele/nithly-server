import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Database } from '../../database/database.js';

export type AuditAction =
  | 'account.password_changed'
  | 'workspace.created'
  | 'workspace.renamed'
  | 'invitation.sent'
  | 'invitation.resent'
  | 'invitation.cancelled'
  | 'member.joined'
  | 'member.removed'
  | 'website.created'
  | 'website.renamed'
  | 'website.domain_set'
  | 'website.domain_released'
  | 'website.verification_issued'
  | 'website.domain_verified'
  | 'website.domain_recovered'
  | 'website.archived'
  | 'website.restored'
  | 'form.created'
  | 'form.renamed'
  | 'form.published'
  | 'form.closed'
  | 'form.reopened'
  | 'form.archived'
  | 'form.restored'
  | 'form.notifications_changed'
  | 'submission.marked_spam'
  | 'submission.marked_not_spam'
  | 'submissions.exported'
  | 'submission.corrected'
  | 'submission.restricted'
  | 'submission.unrestricted'
  | 'submission.deleted'
  | 'consent.withdrawn'
  | 'personal_data.exported'
  | 'personal_data.deleted'
  | 'submissions.expired'
  | 'privacy.details_changed'
  | 'privacy.retention_changed'
  // Support approval from before self-service activation: kept for history.
  | 'workspace.collection_approved'
  | 'workspace.collection_revoked'
  | 'workspace.collection_flagged'
  | 'workspace.collection_review_approved'
  | 'workspace.collection_review_rejected'
  | 'workspace.collection_suspended'
  | 'workspace.collection_restored'
  | 'privacy.agreements_accepted'
  | 'privacy.agreements_rejected';
export type AuditResource = {
  type: 'account' | 'workspace' | 'invitation' | 'membership' | 'website' | 'form' | 'submission';
  id: string;
};
export type AuditDetails = Record<string, string | number | boolean | null>;
export type AuditEvent = {
  _id: string;
  actorUserId: string;
  action: AuditAction;
  resource: AuditResource;
  details?: AuditDetails;
  requestId: string;
  occurredAt: Date;
  /** Removed by MongoDB after this time (AUDIT_RETENTION_DAYS). */
  purgeAt: Date;
} & ({ scope: 'account' } | { scope: 'workspace'; orgId: string });

/** Owns `audit_events`: their documents and indexes. */
@Injectable()
export class AuditRepository implements OnModuleInit {
  constructor(private readonly database: Database) {}

  get auditEvents() {
    return this.database.collection<AuditEvent>('audit_events');
  }

  /**
   * Declares the indexes on startup. Keep each definition exactly as it is: MongoDB refuses a
   * changed definition under the same name, and creates a second index under a new one.
   */
  async onModuleInit() {
    await this.database.connect();
    await Promise.all([
      this.auditEvents.createIndex(
        { orgId: 1, occurredAt: -1, _id: -1 },
        { partialFilterExpression: { scope: 'workspace' } },
      ),
      this.auditEvents.createIndex({ actorUserId: 1, occurredAt: -1 }),
      this.auditEvents.createIndex({ purgeAt: 1 }, { expireAfterSeconds: 0 }),
    ]);
  }
}
