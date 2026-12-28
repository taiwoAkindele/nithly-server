/**
 * Every collection the application stores, and what it holds.
 *
 * - `tenant`: documents belong to one workspace and are reachable only through a scope.
 * - `personal`: it can hold personal data of the people who fill in forms (`respondents`), of
 *   members (`members`, handled by account deletion), or online identifiers of website visitors
 *   who consented to analytics (`visitors`, removed by `nithly('forget')` and by expiry).
 * - `response`: what erasing a response does to the documents about it. `erased`: they go.
 *   `anonymised`: they stay, with nothing personal behind them. `cancelled`: waiting work about
 *   it stops. `expires`: identifiers only, gone within minutes on their own. An erasure
 *   participant must cover every `erased` and `anonymised` collection.
 */
export const collections = {
  analytics_deletion_keys: { tenant: true, personal: 'visitors', response: false },
  analytics_page_views: { tenant: true, personal: 'visitors', response: false },
  analytics_sessions: { tenant: true, personal: 'visitors', response: false },
  analytics_usage: { tenant: true, personal: false, response: false },
  api_keys: { tenant: true, personal: false, response: false },
  audit_events: { tenant: false, personal: 'members', response: false },
  consent_records: { tenant: true, personal: 'respondents', response: 'erased' },
  conversions: { tenant: true, personal: false, response: 'anonymised' },
  domain_verifications: { tenant: true, personal: false, response: false },
  export_tickets: { tenant: true, personal: false, response: 'expires' },
  form_versions: { tenant: true, personal: false, response: false },
  forms: { tenant: true, personal: false, response: false },
  invitation_history: { tenant: true, personal: 'members', response: false },
  invitations: { tenant: true, personal: 'members', response: false },
  job_attempts: { tenant: false, personal: false, response: false },
  jobs: { tenant: false, personal: false, response: 'cancelled' },
  memberships: { tenant: true, personal: false, response: false },
  notification_deliveries: { tenant: true, personal: false, response: 'erased' },
  organizations: { tenant: true, personal: false, response: false },
  password_codes: { tenant: false, personal: 'members', response: false },
  privacy_settings: { tenant: true, personal: false, response: false },
  rate_limits: { tenant: false, personal: false, response: false },
  registration_links: { tenant: false, personal: 'members', response: false },
  sessions: { tenant: false, personal: 'members', response: false },
  sign_in_attempts: { tenant: false, personal: false, response: false },
  submission_events: { tenant: true, personal: false, response: 'erased' },
  submission_receipts: { tenant: false, personal: false, response: 'erased' },
  submissions: { tenant: true, personal: 'respondents', response: 'erased' },
  users: { tenant: false, personal: 'members', response: false },
  website_domains: { tenant: true, personal: false, response: false },
  website_environments: { tenant: true, personal: false, response: false },
  websites: { tenant: true, personal: false, response: false },
};
