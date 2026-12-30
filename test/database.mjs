import { Database } from '../dist/database/database.js';

/**
 * The database as the tests read and write it: each collection by the name the tests use, plus
 * transactions and the client. Collections belong to their modules' repositories in the code; the
 * tests reach them directly to arrange and check stored state.
 */
const collections = {
  apiKeys: 'api_keys',
  analyticsSessions: 'analytics_sessions',
  analyticsPageViews: 'analytics_page_views',
  analyticsUsage: 'analytics_usage',
  analyticsDeletionKeys: 'analytics_deletion_keys',
  visitOutcomes: 'visit_outcomes',
  users: 'users',
  sessions: 'sessions',
  passwordResets: 'password_codes',
  registrationLinks: 'registration_links',
  signInAttempts: 'sign_in_attempts',
  organizations: 'organizations',
  memberships: 'memberships',
  invitations: 'invitations',
  invitationHistory: 'invitation_history',
  rateLimits: 'rate_limits',
  auditEvents: 'audit_events',
  websites: 'websites',
  websiteDomains: 'website_domains',
  domainVerifications: 'domain_verifications',
  websiteEnvironments: 'website_environments',
  jobs: 'jobs',
  jobAttempts: 'job_attempts',
  forms: 'forms',
  formVersions: 'form_versions',
  submissions: 'submissions',
  submissionReceipts: 'submission_receipts',
  submissionEvents: 'submission_events',
  conversions: 'conversions',
  notificationDeliveries: 'notification_deliveries',
  consentRecords: 'consent_records',
  privacySettings: 'privacy_settings',
  exportTickets: 'export_tickets',
  contacts: 'contacts',
  contactActivity: 'contact_activity',
  contactNotes: 'contact_notes',
  contactTags: 'contact_tags',
  contactViews: 'contact_views',
  contactImports: 'contact_imports',
  contactImportRows: 'contact_import_rows',
  contactSuppressions: 'contact_suppressions',
  campaigns: 'campaigns',
  campaignNames: 'campaign_names',
  campaignLinks: 'campaign_links',
  campaignAssets: 'campaign_assets',
  campaignExpenses: 'campaign_expenses',
  workflows: 'workflows',
  workflowVersions: 'workflow_versions',
  workflowActivations: 'workflow_activations',
  workflowRuns: 'workflow_runs',
  emailMessages: 'email_messages',
  emailStops: 'email_stops',
  replyAddresses: 'reply_addresses',
  emailWorkspaces: 'email_workspaces',
  emailSettings: 'email_settings',
  emailSuppressions: 'email_suppressions',
  emailRecipients: 'email_recipients',
  emailDays: 'email_days',
  mailDays: 'mail_days',
  emailEvents: 'email_events',
};

export const databaseOf = (app) => {
  const database = app.get(Database);
  return new Proxy(database, {
    get: (target, key) => {
      if (Object.hasOwn(collections, key)) {
        return target.collection(collections[key]);
      }
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
};
