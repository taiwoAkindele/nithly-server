import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { AuthModule } from '../auth/index.js';
import { AnalyticsModule } from '../analytics/index.js';
import { CampaignCatalogModule } from '../campaign-catalog/index.js';
import { FormCatalogModule } from '../form-catalog/index.js';
import { SubmissionsModule } from '../submissions/index.js';
import { WebsitesModule } from '../websites/index.js';
import { AddressCleanup } from './address-cleanup.js';
import { ConversionCounts } from './conversion-counts.js';
import { ReportsController } from './reports.controller.js';
import { Reports } from './reports.service.js';

@Module({
  imports: [
    AuthModule,
    AccessModule,
    AuditModule,
    AnalyticsModule,
    CampaignCatalogModule,
    FormCatalogModule,
    WebsitesModule,
    SubmissionsModule,
  ],
  controllers: [ReportsController],
  providers: [AddressCleanup, Reports, ConversionCounts],
  exports: [ConversionCounts],
})
export class ReportsModule {}
