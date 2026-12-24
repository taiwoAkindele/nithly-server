import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { AuthModule } from '../auth/index.js';
import { ApiKeyRecordsModule } from '../api-keys/index.js';
import { DomainLookup } from './domain-lookup.js';
import { WebsiteCatalog } from './website-catalog.js';
import { WebsitesController } from './websites.controller.js';
import { WebsitesRepository } from './websites.repository.js';
import { WebsitesService } from './websites.service.js';

@Module({
  imports: [AuthModule, AccessModule, AuditModule, ApiKeyRecordsModule],
  controllers: [WebsitesController],
  providers: [WebsitesService, DomainLookup, WebsitesRepository, WebsiteCatalog],
  // The repository is for domain recovery, in this folder; other modules use WebsiteCatalog.
  exports: [WebsiteCatalog, DomainLookup, WebsitesRepository],
})
export class WebsitesModule {}
