import type { CreateIndexesOptions, IndexSpecification } from 'mongodb';
import type { Migration } from '../database/migrations.js';

type Website = {
  _id: string;
  analytics?: { enabled?: boolean };
  visitAnalytics?: { enabled: boolean; since?: Date };
};

export const consentedVisitIndexes: Record<
  string,
  readonly (readonly [IndexSpecification, CreateIndexesOptions])[]
> = {
  analytics_closed_visits: [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]],
  analytics_sessions: [
    [{ environmentId: 1, handle: 1 }, { partialFilterExpression: { handle: { $exists: true } } }],
  ],
  analytics_deletion_keys: [
    [{ requestedAt: 1 }, { partialFilterExpression: { requestedAt: { $exists: true } } }],
  ],
};

/**
 * Visits that were withdrawn or deleted, and finding a visit by the reference a form was sent with.
 *
 * Each website's choice about analytics moves to a field of its own, and the one that earlier
 * servers read is turned off. So after a rollback they collect nothing, rather than under their
 * own rules of consent. A website that had analytics off stays off. Deletes nothing, and running
 * it again changes nothing more.
 */
export const addConsentedVisits: Migration = {
  id: '0018-consented-visits',
  description: 'Record closed visits, and keep earlier servers from collecting analytics',
  apply: async ({ db }) => {
    for (const [collection, indexes] of Object.entries(consentedVisitIndexes)) {
      for (const [keys, options] of indexes) {
        await db.collection(collection).createIndex(keys, options);
      }
    }
    await db.collection<Website>('websites').updateMany({ visitAnalytics: { $exists: false } }, [
      {
        $set: {
          visitAnalytics: {
            $cond: [
              { $ne: ['$analytics.enabled', false] },
              { enabled: true },
              // Since when isn't recorded: at the latest since the website last changed.
              { enabled: false, since: '$updatedAt' },
            ],
          },
        },
      },
      { $set: { 'analytics.enabled': false } },
    ]);
  },
};
