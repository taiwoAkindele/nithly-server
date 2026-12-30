import { randomUUID } from 'node:crypto';
import type { Migration } from '../database/migrations.js';

/** Long enough for servers from before this release to have stopped making contacts. */
const settleMs = 15 * 60_000;

/**
 * Queues one job per workspace that has conversions, to tell which came from new contacts and
 * which from people already known. It only queues: the jobs run in the background, and a job
 * already queued or done is left alone.
 */
export const queueContactHistory: Migration = {
  id: '0011-queue-contact-history',
  description: 'Queue telling new contacts from known ones in the responses workspaces have',
  apply: async ({ db }) => {
    const organizations = db
      .collection<{ _id: string }>('organizations')
      .find({}, { projection: { _id: 1 } });
    for await (const { _id: orgId } of organizations) {
      if (!(await db.collection('conversions').findOne({ orgId }, { projection: { _id: 1 } }))) {
        continue;
      }
      const now = new Date();
      const key = `contacts.history:${orgId}`;
      await db.collection<{ _id: string; key: string }>('jobs').updateOne(
        { key },
        {
          $setOnInsert: {
            _id: randomUUID(),
            key,
            type: 'contacts.history',
            orgId,
            payload: {},
            status: 'pending',
            attempts: 0,
            maxAttempts: 10,
            nextRunAt: new Date(now.getTime() + settleMs),
            createdAt: now,
            updatedAt: now,
          },
        },
        { upsert: true },
      );
    }
  },
};
