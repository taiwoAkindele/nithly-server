import type { Migration } from '../database/migrations.js';
import { baseline } from './0001-baseline-indexes.js';
import { removeRetiredPrivacySettings } from './0002-remove-retired-privacy-settings.js';
import { addApiKeyIndexes } from './0003-api-key-indexes.js';
import { addConversionReportIndexes } from './0004-conversion-report-indexes.js';
import { addAnalyticsIndexes } from './0005-analytics-indexes.js';
import { addAnalyticsDeletionKeyIndexes } from './0006-analytics-deletion-keys.js';
import { addContactIndexes } from './0007-contact-indexes.js';
import { consentWithoutResponse } from './0008-consent-without-response.js';
import { queueContactBackfill } from './0009-queue-contact-backfill.js';
import { addCampaignIndexes } from './0010-campaign-indexes.js';
import { queueContactHistory } from './0011-queue-contact-history.js';
import { addVisitOutcomeIndexes } from './0012-visit-outcomes.js';
import { addJobHistoryIndex } from './0013-job-history-index.js';
import { addAutomationIndexes } from './0014-automation-indexes.js';
import { addMailRecordIndexes } from './0015-mail-records.js';
import { addSendingSafety } from './0016-sending-safety.js';
import { addDeletionRequests } from './0017-deletion-requests.js';
import { addConsentedVisits } from './0018-consented-visits.js';

/**
 * Every migration, in the order it runs. Add new ones at the end, as `NNNN-what-it-does.ts`;
 * never edit, rename or reorder one that has been released. See docs/runbooks/migrations.md.
 */
export const migrations: readonly Migration[] = [
  baseline,
  removeRetiredPrivacySettings,
  addApiKeyIndexes,
  addConversionReportIndexes,
  addAnalyticsIndexes,
  addAnalyticsDeletionKeyIndexes,
  addContactIndexes,
  consentWithoutResponse,
  queueContactBackfill,
  addCampaignIndexes,
  queueContactHistory,
  addVisitOutcomeIndexes,
  addJobHistoryIndex,
  addAutomationIndexes,
  addMailRecordIndexes,
  addSendingSafety,
  addDeletionRequests,
  addConsentedVisits,
];
