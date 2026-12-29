import type { Migration } from '../database/migrations.js';

const former = 'submissionId_1';

/**
 * Consent can be recorded by the business itself, or outlive its response, so a record no longer
 * always names one. The unique index then covers only those that do. The new index is made
 * before the old one goes, so one response never gets two records, and the previous version of
 * the server keeps working: its queries use either. No data changes.
 */
export const consentWithoutResponse: Migration = {
  id: '0008-consent-without-response',
  description: 'Let consent records exist without a response',
  apply: async ({ db }) => {
    const records = db.collection('consent_records');
    await records.createIndex(
      { submissionId: 1 },
      {
        unique: true,
        name: 'consent_per_response',
        partialFilterExpression: { submissionId: { $exists: true } },
      },
    );
    const existing = await records.indexes();
    if (existing.some(({ name }) => name === former)) {
      await records.dropIndex(former);
    }
  },
};
