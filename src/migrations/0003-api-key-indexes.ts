import type { Migration } from '../database/migrations.js';
export const apiKeyIndexCollection = 'api_keys';

export const apiKeyIndexes = {
  verifier: { verifier: 1 },
  website: { orgId: 1, websiteId: 1, revokedAt: -1, createdAt: -1, _id: -1 },
} as const;

export const addApiKeyIndexes: Migration = {
  id: '0003-api-key-indexes',
  description: 'Index API key verifiers and website key lists',
  apply: async ({ db }) => {
    const keys = db.collection(apiKeyIndexCollection);
    await keys.createIndex(apiKeyIndexes.verifier, { unique: true });
    await keys.createIndex(apiKeyIndexes.website);
  },
};
