import { Injectable } from '@nestjs/common';
import { Database } from '../../database/database.js';

export type AuditAction =
  | 'account.password_changed'
  | 'account.email_verified'
  | 'account.agreements_accepted'
  | 'workspace.created'
  | 'workspace.renamed'
  | 'workspace.time_zone_changed'
  | 'workspace.currency_changed'
  | 'invitation.sent'
  | 'invitation.resent'
  | 'invitation.cancelled'
  | 'member.joined'
  | 'member.removed'
  | 'member.access_changed'
  | 'website.created'
  | 'website.renamed'
  | 'website.domain_set'
  | 'website.domain_released'
  | 'website.verification_issued'
  | 'website.domain_verified'
  | 'website.domain_recovered'
  | 'website.archived'
  | 'website.restored'
  | 'api_key.created'
  | 'api_key.revoked'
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
  | 'privacy.analytics_retention_changed'
  | 'privacy.contact_retention_changed'
  | 'contact.marketing_changed'
  | 'contact.restricted'
  | 'contact.unrestricted'
  | 'contact.deleted'
  | 'contact.restored'
  | 'contact.erased'
  | 'contacts.expired'
  | 'contacts.imported'
  | 'contacts.exported'
  | 'website.analytics_changed'
  | 'website.hidden_paths_changed'
  | 'website.recorded_paths_cleaned'
  | 'campaign.created'
  | 'campaign.updated'
  | 'campaign.started'
  | 'campaign.ended'
  | 'campaign.archived'
  | 'campaign.restored'
  | 'campaign.name_added'
  | 'campaign.name_removed'
  | 'campaign.link_created'
  | 'campaign.link_changed'
  | 'campaign.asset_added'
  | 'campaign.asset_removed'
  | 'campaign.budget_changed'
  | 'campaign.expense_added'
  | 'campaign.expense_changed'
  | 'campaign.expense_removed'
  | 'campaigns.exported'
  | 'workflow.created'
  | 'workflow.updated'
  | 'workflow.published'
  | 'workflow.activated'
  | 'workflow.paused'
  | 'workflow.archived'
  | 'workflow.restored'
  | 'workflow.deleted'
  | 'email.test_sent'
  | 'email.reply_address_added'
  | 'email.reply_address_verified'
  | 'email.reply_address_declined'
  | 'email.reply_address_removed'
  | 'email.sending_held'
  | 'email.sending_released'
  | 'email.sending_changed'
  // Support approval from before self-service activation: kept for history.
  | 'workspace.collection_approved'
  | 'workspace.collection_revoked'
  | 'workspace.collection_flagged'
  | 'workspace.collection_review_approved'
  | 'workspace.collection_review_rejected'
  | 'workspace.collection_suspended'
  | 'workspace.collection_restored'
  // History only: agreement decisions from before business onboarding took them over.
  | 'privacy.agreements_accepted'
  | 'privacy.agreements_rejected';
export type AuditResource = {
  type:
    | 'account'
    | 'workspace'
    | 'invitation'
    | 'membership'
    | 'website'
    | 'form'
    | 'submission'
    | 'contact'
    | 'campaign'
    | 'workflow'
    | 'reply_address'
    | 'api_key';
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

/** Owns `audit_events`: their documents. Indexes are created by migrations. */
@Injectable()
export class AuditRepository {
  constructor(private readonly database: Database) {}

  get auditEvents() {
    return this.database.collection<AuditEvent>('audit_events');
  }
}
