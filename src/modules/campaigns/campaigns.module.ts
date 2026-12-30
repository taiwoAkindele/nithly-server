import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { JobsModule } from '../../platform/jobs/jobs.module.js';
import { AnalyticsModule } from '../analytics/index.js';
import { AuthModule } from '../auth/index.js';
import { CampaignCatalogModule } from '../campaign-catalog/index.js';
import { ContactsModule } from '../contacts/index.js';
import { FormCatalogModule } from '../form-catalog/index.js';
import { PrivacyModule } from '../privacy/index.js';
import { ReportsModule } from '../reports/index.js';
import { ResponsesModule } from '../responses/index.js';
import { WebsitesModule } from '../websites/index.js';
import { CampaignAssets } from './campaign-assets.service.js';
import { CampaignAvailability } from './campaign-availability.js';
import { CampaignExports } from './campaign-exports.js';
import { CampaignLinks } from './campaign-links.service.js';
import { CampaignNames } from './campaign-names.service.js';
import { CampaignResultsReader } from './campaign-performance.service.js';
import { CampaignSpending } from './campaign-spending.service.js';
import { CampaignWork } from './campaign-work.js';
import {
  CampaignExportsController,
  CampaignLinksController,
  CampaignNamesController,
  CampaignsController,
} from './campaigns.controller.js';
import { Campaigns } from './campaigns.service.js';

@Module({
  imports: [
    AuthModule,
    AccessModule,
    AuditModule,
    JobsModule,
    CampaignCatalogModule,
    AnalyticsModule,
    ReportsModule,
    ContactsModule,
    FormCatalogModule,
    WebsitesModule,
    PrivacyModule,
    ResponsesModule,
  ],
  controllers: [
    CampaignsController,
    CampaignLinksController,
    CampaignNamesController,
    CampaignExportsController,
  ],
  providers: [
    CampaignWork,
    CampaignNames,
    CampaignLinks,
    CampaignAssets,
    CampaignAvailability,
    CampaignResultsReader,
    CampaignSpending,
    CampaignExports,
    Campaigns,
  ],
})
export class CampaignsModule {}
