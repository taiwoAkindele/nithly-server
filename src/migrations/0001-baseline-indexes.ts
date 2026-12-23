import { MongoServerError, type CreateIndexesOptions, type IndexSpecification } from 'mongodb';
import type { Migration } from '../database/migrations.js';

/**
 * The indexes every collection had when migrations began to be recorded, exactly as the
 * repositories declared them at startup until then: the same keys, options and names. On a
 * database that already has them, creating them again changes nothing.
 *
 * Frozen: a later change to an index is a new migration, never an edit here.
 */
type IndexDefinition = [
  collection: string,
  keys: IndexSpecification,
  options?: CreateIndexesOptions,
];

const ttl = { expireAfterSeconds: 0 };

export const baselineIndexes: readonly IndexDefinition[] = [
  // core: users, workspaces
  ['users', { issuer: 1, subject: 1 }, { unique: true }],
  ['organizations', { createdBy: 1, operationId: 1 }, { unique: true }],
  ['memberships', { orgId: 1, userId: 1 }, { unique: true }],
  ['memberships', { userId: 1, orgId: 1 }],
  // common: rate limits
  ['rate_limits', { expiresAt: 1 }, ttl],
  // platform: audit
  [
    'audit_events',
    { orgId: 1, occurredAt: -1, _id: -1 },
    { partialFilterExpression: { scope: 'workspace' } },
  ],
  ['audit_events', { actorUserId: 1, occurredAt: -1 }],
  ['audit_events', { purgeAt: 1 }, ttl],
  // auth: sessions, password codes and registration links
  ['sessions', { expiresAt: 1 }, ttl],
  ['sessions', { userId: 1 }],
  ['sign_in_attempts', { expiresAt: 1 }, ttl],
  ['password_codes', { expiresAt: 1 }, ttl],
  ['password_codes', { digest: 1 }],
  ['registration_links', { tokenHash: 1 }, { unique: true }],
  ['registration_links', { expiresAt: 1 }, ttl],
  // form-catalog: forms and versions
  ['forms', { publicId: 1 }, { unique: true, name: 'form_public_id' }],
  ['forms', { orgId: 1, createdBy: 1, operationId: 1 }, { unique: true, name: 'form_operation' }],
  ['forms', { orgId: 1, websiteId: 1, status: 1, updatedAt: -1, _id: -1 }],
  ['forms', { orgId: 1, status: 1, updatedAt: -1, _id: -1 }],
  ['form_versions', { formId: 1, version: 1 }, { unique: true, name: 'form_version' }],
  // notifications
  ['notification_deliveries', { orgId: 1, formId: 1, createdAt: -1 }],
  ['notification_deliveries', { submissionId: 1 }],
  // organizations: invitations
  ['invitations', { orgId: 1, email: 1 }, { unique: true }],
  ['invitations', { tokenHash: 1 }, { unique: true }],
  ['invitations', { expiresAt: 1 }, ttl],
  ['invitation_history', { orgId: 1 }],
  ['invitation_history', { purgeAt: 1 }, ttl],
  // privacy
  ['privacy_settings', { orgId: 1 }, { unique: true }],
  // responses: export downloads
  ['export_tickets', { expiresAt: 1 }, ttl],
  // submissions
  ['submissions', { orgId: 1, formId: 1, environment: 1, status: 1, receivedAt: -1, _id: -1 }],
  ['submissions', { orgId: 1, websiteId: 1, environment: 1, receivedAt: -1, _id: -1 }],
  [
    'submissions',
    { orgId: 1, email: 1, receivedAt: -1 },
    { partialFilterExpression: { email: { $exists: true } } },
  ],
  ['submissions', { retainUntil: 1 }],
  ['submission_receipts', { expiresAt: 1 }, ttl],
  ['submission_receipts', { submissionId: 1 }],
  ['submission_events', { orgId: 1, submissionId: 1, at: 1 }],
  ['conversions', { submissionId: 1 }, { unique: true }],
  ['conversions', { orgId: 1, websiteId: 1, status: 1, occurredAt: -1 }],
  ['consent_records', { submissionId: 1 }, { unique: true }],
  [
    'consent_records',
    { orgId: 1, email: 1, createdAt: -1 },
    { partialFilterExpression: { email: { $exists: true } } },
  ],
  // websites
  [
    'websites',
    { orgId: 1, createdBy: 1, operationId: 1 },
    { unique: true, name: 'website_operation' },
  ],
  ['websites', { orgId: 1, status: 1, createdAt: -1, _id: -1 }],
  [
    'website_domains',
    { hostname: 1 },
    { unique: true, name: 'verified_hostname', partialFilterExpression: { status: 'verified' } },
  ],
  [
    'website_domains',
    { orgId: 1, hostname: 1 },
    {
      unique: true,
      name: 'live_hostname_per_workspace',
      partialFilterExpression: { status: { $in: ['unverified', 'verified'] } },
    },
  ],
  [
    'website_domains',
    { websiteId: 1, primary: 1 },
    {
      unique: true,
      name: 'live_primary_per_website',
      partialFilterExpression: { primary: true, status: { $in: ['unverified', 'verified'] } },
    },
  ],
  ['website_domains', { orgId: 1, websiteId: 1, status: 1, releasedAt: -1 }],
  [
    'domain_verifications',
    { domainId: 1 },
    {
      unique: true,
      name: 'active_challenge_per_domain',
      partialFilterExpression: { state: 'active' },
    },
  ],
  ['domain_verifications', { orgId: 1, websiteId: 1, createdAt: -1 }],
  ['website_environments', { websiteId: 1, environment: 1 }, { unique: true }],
  // platform: jobs
  ['jobs', { key: 1 }, { unique: true, name: 'job_key' }],
  ['jobs', { status: 1, type: 1, nextRunAt: 1 }],
  ['jobs', { status: 1, type: 1, 'lease.until': 1 }],
  ['jobs', { purgeAt: 1 }, ttl],
  ['job_attempts', { jobId: 1, startedAt: 1 }],
  ['job_attempts', { purgeAt: 1 }, ttl],
];

/** MongoDB's default name for an index without one: `field_direction` joined by `_`. */
export const indexName = (keys: IndexSpecification, options?: CreateIndexesOptions) =>
  options?.name ??
  Object.entries(keys as Record<string, number>)
    .map(([field, direction]) => `${field}_${direction}`)
    .join('_');

export const baseline: Migration = {
  id: '0001-baseline-indexes',
  description: 'Indexes as declared at startup before migrations were recorded.',
  async plan({ db }) {
    const missing: string[] = [];
    const existing = new Map<string, Set<string>>();
    for (const [collection, keys, options] of baselineIndexes) {
      if (!existing.has(collection)) {
        const names = await db
          .collection(collection)
          .listIndexes()
          .toArray()
          .then((indexes) => indexes.map(({ name }) => String(name)))
          .catch((error: unknown) => {
            // A collection that doesn't exist yet has no indexes.
            if (error instanceof MongoServerError && error.code === 26) {
              return [];
            }
            throw error;
          });
        existing.set(collection, new Set(names));
      }
      const name = indexName(keys, options);
      if (!existing.get(collection)?.has(name)) {
        missing.push(`create index ${collection}.${name}`);
      }
    }
    return missing;
  },
  async apply({ db }) {
    for (const [collection, keys, options] of baselineIndexes) {
      await db.collection(collection).createIndex(keys, options ?? {});
    }
  },
};
