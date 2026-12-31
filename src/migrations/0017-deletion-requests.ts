import type { CreateIndexesOptions, IndexSpecification } from 'mongodb';
import type { Migration } from '../database/migrations.js';

type Lock = { why: string; at: Date; by: string; reference?: string };
type State = {
  _id: string;
  recovery?: Lock;
  stopped?: Lock;
  minimumRelease?: number;
};

const ttl = { expireAfterSeconds: 0 };
export const deletionRequestIndexes: Record<
  string,
  readonly (readonly [IndexSpecification, CreateIndexesOptions])[]
> = {
  deletion_requests: [
    [
      { orgId: 1, about: 1 },
      { unique: true, partialFilterExpression: { state: 'pending' } },
    ],
    [{ state: 1, requestedAt: 1 }, {}],
    [{ state: 1, completedAt: 1 }, {}],
    [{ purgeAt: 1 }, ttl],
  ],
  contact_suppressions: [
    [{ changedAt: 1 }, {}],
    [{ purgeAt: 1 }, ttl],
  ],
  contacts: [[{ stateAt: 1 }, { partialFilterExpression: { stateAt: { $exists: true } } }]],
};

/** The release that comes with this. See `minimumRelease` in src/platform/safety. */
const release = 2;

/**
 * Deletions are written down before they are done, and opt-outs say when they changed.
 *
 * It also stops earlier servers for good: they delete, unsubscribe and collect in ways a restore
 * would undo. They stop for whatever stands in `recovery`, so that is what they find from now on,
 * and a recovery that is under way moves to a field of its own. Deletes nothing, and running it
 * again changes nothing more.
 */
export const addDeletionRequests: Migration = {
  id: '0017-deletion-requests',
  description: 'Record deletions before doing them, and keep earlier servers from running',
  apply: async ({ db }) => {
    for (const [collection, indexes] of Object.entries(deletionRequestIndexes)) {
      for (const [keys, options] of indexes) {
        await db.collection(collection).createIndex(keys, options);
      }
    }
    const states = db.collection<State>('platform_state');
    const state = await states.findOne({ _id: 'platform' });
    if (!state) {
      // The server makes it, with all of this in it, the first time it runs.
      return;
    }
    if (state.recovery && state.recovery.by !== 'newer_server' && !state.stopped) {
      await states.updateOne({ _id: 'platform' }, { $set: { stopped: state.recovery } });
    }
    await states.updateOne(
      { _id: 'platform' },
      {
        $set: {
          recovery: {
            why: 'announced',
            at: new Date(0),
            by: 'newer_server',
            reference: 'minimum release',
          },
        },
        $max: { minimumRelease: release },
      },
    );
  },
};
