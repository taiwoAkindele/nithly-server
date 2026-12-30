import type { Migration } from '../database/migrations.js';

/**
 * Counting the jobs that finished or failed in the last day, every minute, without going
 * through three months of history. Creates one index only.
 */
export const addJobHistoryIndex: Migration = {
  id: '0013-job-history-index',
  description: 'Create the index that job health counts finished and failed jobs with',
  apply: async ({ db }) => {
    await db
      .collection('jobs')
      .createIndex(
        { status: 1, finishedAt: 1, type: 1 },
        { partialFilterExpression: { finishedAt: { $exists: true } }, name: 'job_history' },
      );
  },
};
