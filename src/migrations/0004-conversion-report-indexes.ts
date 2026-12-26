import type { Migration } from '../database/migrations.js';

export const conversionReportIndexCollection = 'conversions';

/**
 * Workspace-wide reports: counted conversions in a period, across every website. Reports of one
 * website use the baseline's `{ orgId, websiteId, status, occurredAt }` index.
 */
export const conversionReportIndexes = {
  workspace: { orgId: 1, status: 1, occurredAt: 1 },
} as const;

export const addConversionReportIndexes: Migration = {
  id: '0004-conversion-report-indexes',
  description: 'Index counted conversions by workspace and time, for reports',
  apply: async ({ db }) => {
    await db
      .collection(conversionReportIndexCollection)
      .createIndex(conversionReportIndexes.workspace);
  },
};
