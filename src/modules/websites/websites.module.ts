import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { DomainLookup } from './domain-lookup.js';
import { WebsitesController } from './websites.controller.js';
import { WebsitesRepository } from './websites.repository.js';
import { WebsitesService } from './websites.service.js';

@Module({
  imports: [AuthModule, AccessModule, AuditModule],
  controllers: [WebsitesController],
  providers: [WebsitesService, DomainLookup, WebsitesRepository],
  exports: [WebsitesService, DomainLookup, WebsitesRepository],
})
export class WebsitesModule {}
