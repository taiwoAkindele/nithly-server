import type { Migration } from '../database/migrations.js';

/**
 * Analytics collections: sessions, page views and daily usage. Each expires by itself
 * (MongoDB's TTL monitor removes documents once `expiresAt` passes): page views after 90 days,
 * sessions 13 months after they were last seen, usage counters after 35 days.
 */
export const analyticsIndexes = {
  analytics_sessions: [
    [{ environmentId: 1, sessionId: 1 }, { unique: true }],
    [{ orgId: 1, websiteId: 1, environment: 1, startedAt: 1 }, {}],
    [{ orgId: 1, environment: 1, startedAt: 1 }, {}],
    [{ environmentId: 1, visitorId: 1, startedAt: 1 }, {}],
    [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
  ],
  analytics_page_views: [
    [{ environmentId: 1, eventId: 1 }, { unique: true }],
    [{ orgId: 1, websiteId: 1, environment: 1, at: 1 }, {}],
    [{ orgId: 1, environment: 1, at: 1 }, {}],
    [{ environmentId: 1, at: -1 }, {}],
    [{ environmentId: 1, visitorId: 1 }, {}],
    [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
  ],
  analytics_usage: [
    [{ environmentId: 1, day: 1 }, {}],
    [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
  ],
} as const;

export const addAnalyticsIndexes: Migration = {
  id: '0005-analytics-indexes',
  description: 'Create analytics session, page view and usage indexes, with expiry',
  apply: async ({ db }) => {
    for (const [collection, indexes] of Object.entries(analyticsIndexes)) {
      for (const [keys, options] of indexes) {
        await db.collection(collection).createIndex(keys, options);
      }
    }
  },
};
