import type { CreateIndexesOptions, IndexSpecification } from 'mongodb';
import type { Migration } from '../database/migrations.js';

/**
 * Contacts: one per address in a workspace, the lists' orders and filters, search by the start of
 * words, timelines, and the expiry of deleted contacts and staged import rows. Also the index the
 * hourly check for responses without a contact reads. Creates indexes only.
 */
const present = (field: string) => ({ partialFilterExpression: { [field]: { $exists: true } } });

export const contactCollectionIndexes: Record<
  string,
  readonly (readonly [IndexSpecification, CreateIndexesOptions])[]
> = {
  contacts: [
    [
      { orgId: 1, email: 1 },
      { unique: true, name: 'contact_email', ...present('email') },
    ],
    [
      { orgId: 1, operationId: 1 },
      { unique: true, name: 'contact_operation', ...present('operationId') },
    ],
    [{ orgId: 1, state: 1, lastActivityAt: -1, _id: -1 }, {}],
    [{ orgId: 1, state: 1, createdAt: -1, _id: -1 }, {}],
    [{ orgId: 1, state: 1, sortName: 1, _id: 1 }, {}],
    [{ orgId: 1, state: 1, searchTokens: 1 }, {}],
    [{ orgId: 1, state: 1, status: 1, lastActivityAt: -1, _id: -1 }, {}],
    [{ orgId: 1, state: 1, ownerId: 1, lastActivityAt: -1, _id: -1 }, {}],
    [{ orgId: 1, state: 1, tagIds: 1, lastActivityAt: -1, _id: -1 }, {}],
    [{ purgeAt: 1 }, present('purgeAt')],
  ],
  contact_activity: [[{ orgId: 1, contactId: 1, at: -1, _id: -1 }, {}]],
  contact_notes: [[{ orgId: 1, contactId: 1, createdAt: -1 }, {}]],
  contact_tags: [
    [
      { orgId: 1, key: 1 },
      { unique: true, name: 'contact_tag_name' },
    ],
  ],
  contact_views: [[{ orgId: 1, userId: 1 }, {}]],
  contact_imports: [
    [{ orgId: 1, createdAt: -1 }, {}],
    [
      { orgId: 1, state: 1 },
      {
        unique: true,
        name: 'contact_import_running',
        partialFilterExpression: { state: 'running' },
      },
    ],
  ],
  contact_import_rows: [
    [{ orgId: 1, importId: 1, line: 1 }, {}],
    [{ orgId: 1, emailKeys: 1 }, present('emailKeys')],
    [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
  ],
  contact_suppressions: [[{ orgId: 1 }, {}]],
};

export const addContactIndexes: Migration = {
  id: '0007-contact-indexes',
  description: 'Create contact, timeline, tag, import and opt-out indexes',
  apply: async ({ db }) => {
    for (const [collection, indexes] of Object.entries(contactCollectionIndexes)) {
      for (const [keys, options] of indexes) {
        await db.collection(collection).createIndex(keys, options);
      }
    }
    await db.collection('submissions').createIndex({ receivedAt: 1 });
    await db.collection('consent_records').createIndex({ contactId: 1 }, present('contactId'));
  },
};
