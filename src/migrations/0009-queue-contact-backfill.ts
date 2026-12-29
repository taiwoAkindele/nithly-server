import { randomUUID } from 'node:crypto';
import type { Migration } from '../database/migrations.js';

/**
 * Queues one job per workspace that has responses, to make contacts from them. It only queues,
 * so startup stays fast; the jobs run in the background, in this deployment's own database, and
 * a job already queued or done is left alone.
 */
export const queueContactBackfill: Migration = {
  id: '0009-queue-contact-backfill',
  description: 'Queue making contacts from the responses workspaces already have',
  apply: async ({ db }) => {
    const organizations = db
      .collection<{ _id: string }>('organizations')
      .find({}, { projection: { _id: 1 } });
    for await (const { _id: orgId } of organizations) {
      const [answered] = await db
        .collection('submissions')
        .find({ orgId }, { projection: { _id: 1 }, limit: 1 })
        .toArray();
      if (!answered) {
        continue;
      }
      const now = new Date();
      const key = `contacts.backfill:${orgId}`;
      await db.collection<{ _id: string; key: string }>('jobs').updateOne(
        { key },
        {
          $setOnInsert: {
            _id: randomUUID(),
            key,
            type: 'contacts.backfill',
            orgId,
            payload: {},
            status: 'pending',
            attempts: 0,
            maxAttempts: 10,
            nextRunAt: now,
            createdAt: now,
            updatedAt: now,
          },
        },
        { upsert: true },
      );
    }
  },
};
