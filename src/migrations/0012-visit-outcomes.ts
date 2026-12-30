import type { CreateIndexesOptions, IndexSpecification } from 'mongodb';
import type { Migration } from '../database/migrations.js';

/**
 * Linking responses to the visits they were sent in, so a spam review corrects conversion
 * rates. On visits and conversions: finding, for a workspace, what was recorded before that and
 * what still has to be carried over. Creates indexes only: nothing recorded is changed, and
 * nothing missing is filled in. Servers from before it work as they did.
 */
export const visitOutcomeIndexes: Record<
  string,
  readonly (readonly [IndexSpecification, CreateIndexesOptions])[]
> = {
  visit_outcomes: [
    [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
    [{ orgId: 1, visitId: 1 }, {}],
    [{ counted: 1, _id: 1 }, { partialFilterExpression: { counted: false } }],
  ],
  analytics_sessions: [[{ orgId: 1, environment: 1, acceptedResponses: 1, startedAt: -1 }, {}]],
  conversions: [
    [
      { visitOutcome: 1, status: 1, orgId: 1 },
      { partialFilterExpression: { visitOutcome: { $exists: true } } },
    ],
    [
      { orgId: 1, visitOutcome: 1, occurredAt: -1 },
      {
        partialFilterExpression: { 'attribution.converting.basis': 'session' },
        name: 'conversion_visit_evidence',
      },
    ],
  ],
};

export const addVisitOutcomeIndexes: Migration = {
  id: '0012-visit-outcomes',
  description: 'Create indexes for linking responses to visits, and for finding unlinked ones',
  apply: async ({ db }) => {
    for (const [collection, indexes] of Object.entries(visitOutcomeIndexes)) {
      for (const [keys, options] of indexes) {
        await db.collection(collection).createIndex(keys, options);
      }
    }
  },
};
