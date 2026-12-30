import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { CampaignCatalog } from './campaign-catalog.js';
import { CampaignsRepository } from './campaigns.repository.js';

@Module({
  imports: [AccessModule],
  providers: [CampaignCatalog, CampaignsRepository],
  // The repository is for the campaigns context only.
  exports: [CampaignCatalog, CampaignsRepository],
})
export class CampaignCatalogModule {}
