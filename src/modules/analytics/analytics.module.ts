import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuthModule } from '../auth/index.js';
import { CampaignCatalogModule } from '../campaign-catalog/index.js';
import { WebsitesModule } from '../websites/index.js';
import { PrivacyModule } from '../privacy/index.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { AnalyticsController, AnalyticsIngestController } from './analytics.controller.js';
import { AnalyticsReads } from './analytics-reads.service.js';
import { AnalyticsRepository } from './analytics.repository.js';
import { AttributionResolver } from './attribution.js';
import { AnalyticsIngest } from './ingest.service.js';
import { AnalyticsLimits } from './limits.js';
import { VisitCounts } from './visit-counts.js';

@Module({
  imports: [
    AuthModule,
    AccessModule,
    AuditModule,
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
    VisitCounts,
  ],
  exports: [AttributionResolver, AnalyticsLimits, VisitCounts],
})
export class AnalyticsModule {}
