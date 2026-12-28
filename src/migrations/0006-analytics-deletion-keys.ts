import type { Migration } from '../database/migrations.js';

/**
 * Visitors' restricted deletion credentials (digests only). Each expires by itself with the
 * visitor's latest visit (TTL on `expiresAt`); `{ environmentId, visitorId }` keeps that expiry
 * in step with the visits and removes a visitor's credentials once used. Creates indexes only.
 */
export const analyticsDeletionKeyIndexes = {
  analytics_deletion_keys: [
    [{ environmentId: 1, visitorId: 1 }, {}],
    [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
  ],
} as const;

export const addAnalyticsDeletionKeyIndexes: Migration = {
  id: '0006-analytics-deletion-keys',
  description: 'Create analytics deletion credential indexes, with expiry',
  apply: async ({ db }) => {
    for (const [collection, indexes] of Object.entries(analyticsDeletionKeyIndexes)) {
      for (const [keys, options] of indexes) {
        await db.collection(collection).createIndex(keys, options);
      }
    }
  },
};
