import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuthModule } from '../auth/index.js';
import { CampaignCatalogModule } from '../campaign-catalog/index.js';
import { WebsitesModule } from '../websites/index.js';
import { PrivacyModule } from '../privacy/index.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { ErasureModule } from '../../platform/erasure/erasure.module.js';
import { SafetyModule } from '../../platform/safety/safety.module.js';
import { AnalyticsController, AnalyticsIngestController } from './analytics.controller.js';
import { AnalyticsReads } from './analytics-reads.service.js';
import { AnalyticsRepository } from './analytics.repository.js';
import { AttributionResolver } from './attribution.js';
import { ClosedVisits } from './closed-visits.js';
import { CountingRecord } from './counting-record.js';
import { AnalyticsIngest } from './ingest.service.js';
import { AnalyticsLimits } from './limits.js';
import { VisitAvailability } from './visit-availability.js';
import { VisitCounts } from './visit-counts.js';
import { VisitDeletions } from './visit-deletions.js';
import { VisitOutcomes } from './visit-outcomes.js';

@Module({
  imports: [
    AuthModule,
    AccessModule,
    AuditModule,
    ErasureModule,
    SafetyModule,
    CampaignCatalogModule,
    WebsitesModule,
    PrivacyModule,
  ],
  controllers: [AnalyticsIngestController, AnalyticsController],
  providers: [
    AnalyticsRepository,
    AnalyticsIngest,
    AnalyticsReads,
    AttributionResolver,
    AnalyticsLimits,
    ClosedVisits,
    CountingRecord,
    VisitAvailability,
    VisitCounts,
    VisitDeletions,
    VisitOutcomes,
  ],
  exports: [AttributionResolver, AnalyticsLimits, VisitAvailability, VisitCounts, VisitOutcomes],
})
export class AnalyticsModule {}
