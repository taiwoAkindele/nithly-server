/**
 * Every collection the application stores, and what it holds.
 *
 * - `tenant`: documents belong to one workspace and are reachable only through a scope.
 * - `personal`: it can hold personal data of the people who fill in forms (`respondents`), of
 *   members (`members`, handled by account deletion), or online identifiers of website visitors
 *   who consented to analytics (`visitors`, removed by `nithly('forget')` and by expiry), or the
 *   keyed digest of an address that was written to (`recipients`: it outlives a response so that
 *   limits, stops and refusals still hold, and nobody can read the address from it).
 * - `response`: what erasing a response does to the documents about it. `erased`: they go.
 *   `anonymised`: they stay, with nothing personal behind them. `cancelled`: waiting work about
 *   it stops. `expires`: identifiers only, gone within minutes on their own. An erasure
 *   participant must cover every `erased` and `anonymised` collection.
 * - `person`: what a request to erase a person does to documents that are about them but don't go
 *   with a response. `erased`: they go. `kept`: the digest of someone who opted out stays, so
 *   nobody writes to them again by accident.
 */
export const collections = {
  // Digests of what was withdrawn or deleted, for two days.
  analytics_closed_visits: { tenant: true, personal: 'visitors', response: false },
  // When the deployment was counting visits. One document, about nobody.
  analytics_counting: { tenant: false, personal: false, response: false },
  analytics_deletion_keys: { tenant: true, personal: 'visitors', response: false },
  analytics_page_views: { tenant: true, personal: 'visitors', response: false },
  analytics_sessions: { tenant: true, personal: 'visitors', response: false },
  analytics_usage: { tenant: true, personal: false, response: false },
  api_keys: { tenant: true, personal: false, response: false },
  audit_events: { tenant: false, personal: 'members', response: false },
  campaign_assets: { tenant: true, personal: false, response: false },
  campaign_expenses: { tenant: true, personal: false, response: false },
  campaign_links: { tenant: true, personal: false, response: false },
  campaign_names: { tenant: true, personal: false, response: false },
  campaigns: { tenant: true, personal: false, response: false },
  consent_records: { tenant: true, personal: 'respondents', response: 'erased' },
  contact_activity: {
    tenant: true,
    personal: 'contacts',
    response: 'anonymised',
    person: 'erased',
  },
  contact_import_rows: { tenant: true, personal: 'contacts', response: false, person: 'erased' },
  contact_imports: { tenant: true, personal: false, response: false },
  contact_notes: { tenant: true, personal: 'contacts', response: false, person: 'erased' },
  contact_suppressions: { tenant: true, personal: 'contacts', response: false, person: 'kept' },
  contact_tags: { tenant: true, personal: false, response: false },
  contact_views: { tenant: true, personal: false, response: false },
  contacts: { tenant: true, personal: 'contacts', response: false, person: 'erased' },
  conversions: { tenant: true, personal: false, response: 'anonymised' },
  // Identifiers of what was deleted, for as long as the safety ledger remembers it.
  deletion_requests: { tenant: false, personal: false, response: false },
  domain_verifications: { tenant: true, personal: false, response: false },
  email_days: { tenant: false, personal: false, response: false },
  email_events: { tenant: false, personal: false, response: false },
  email_messages: { tenant: true, personal: 'respondents', response: 'erased' },
  email_recipients: { tenant: false, personal: 'recipients', response: false },
  email_settings: { tenant: false, personal: false, response: false },
  email_stops: { tenant: true, personal: 'recipients', response: false, person: 'kept' },
  email_suppressions: { tenant: false, personal: 'recipients', response: false },
  email_workspaces: { tenant: true, personal: false, response: false },
  export_tickets: { tenant: true, personal: false, response: 'expires' },
  form_versions: { tenant: true, personal: false, response: false },
  forms: { tenant: true, personal: false, response: false },
  invitation_history: { tenant: true, personal: 'members', response: false },
  invitations: { tenant: true, personal: 'members', response: false },
  job_attempts: { tenant: false, personal: false, response: false },
  jobs: { tenant: false, personal: false, response: 'cancelled' },
  mail_days: { tenant: false, personal: false, response: false },
  mail_settings: { tenant: false, personal: false, response: false },
  mail_usage: { tenant: false, personal: false, response: false },
  memberships: { tenant: true, personal: false, response: false },
  notification_deliveries: { tenant: true, personal: false, response: 'erased' },
  organizations: { tenant: true, personal: false, response: false },
  password_codes: { tenant: false, personal: 'members', response: false },
  platform_state: { tenant: false, personal: false, response: false },
  privacy_settings: { tenant: true, personal: false, response: false },
  rate_limits: { tenant: false, personal: false, response: false },
  registration_links: { tenant: false, personal: 'members', response: false },
  reply_addresses: { tenant: true, personal: 'members', response: false },
  sessions: { tenant: false, personal: 'members', response: false },
  sign_in_attempts: { tenant: false, personal: false, response: false },
  submission_events: { tenant: true, personal: false, response: 'erased' },
  submission_receipts: { tenant: false, personal: false, response: 'anonymised' },
  submissions: { tenant: true, personal: 'respondents', response: 'erased' },
  users: { tenant: false, personal: 'members', response: false },
  visit_outcomes: { tenant: true, personal: 'visitors', response: 'erased' },
  website_domains: { tenant: true, personal: false, response: false },
  website_environments: { tenant: true, personal: false, response: false },
  websites: { tenant: true, personal: false, response: false },
  workflow_activations: { tenant: true, personal: false, response: false },
  workflow_runs: { tenant: true, personal: false, response: 'erased' },
  workflow_versions: { tenant: true, personal: false, response: false },
  workflows: { tenant: true, personal: false, response: false },
};
