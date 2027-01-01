import { Database } from '../dist/database/database.js';

/**
 * The database as the tests read and write it: each collection by the name the tests use, plus
 * transactions and the client. Collections belong to their modules' repositories in the code; the
 * tests reach them directly to arrange and check stored state.
 */
const collections = {
  apiKeys: 'api_keys',
  analyticsClosedVisits: 'analytics_closed_visits',
  analyticsCounting: 'analytics_counting',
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
  deletionRequests: 'deletion_requests',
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
  mailUsage: 'mail_usage',
  mailSettings: 'mail_settings',
  platformState: 'platform_state',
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

/**
 * Room in the provider's account for as many emails as tests send. The free plan's few a day
 * would be used up by files that share a database, and by the next run on the same day.
 */
export const roomForEmail = (db) =>
  db.mailSettings.updateOne(
    { _id: 'limits' },
    {
      $set: {
        values: {
          'provider-daily': 2_000_000,
          'provider-monthly': 20_000_000,
          'notifications-daily': 500_000,
          'notifications-monthly': 5_000_000,
        },
      },
    },
    { upsert: true },
  );
