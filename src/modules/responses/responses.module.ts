import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { ErasureModule } from '../../platform/erasure/erasure.module.js';
import { AuthModule } from '../auth/index.js';
import { FormCatalogModule } from '../form-catalog/index.js';
import { NotificationsModule } from '../notifications/index.js';
import { SubmissionsModule } from '../submissions/index.js';
import { WebsitesModule } from '../websites/index.js';
import { ExportTicketsRepository } from './export-tickets.repository.js';
import { ExportsController, ResponsesController } from './responses.controller.js';
import { Responses } from './responses.service.js';

@Module({
  imports: [
    AuthModule,
    AccessModule,
    AuditModule,
    ErasureModule,
    FormCatalogModule,
    WebsitesModule,
    SubmissionsModule,
    NotificationsModule,
  ],
  controllers: [ResponsesController, ExportsController],
  providers: [Responses, ExportTicketsRepository],
  exports: [Responses, ExportTicketsRepository],
})
export class ResponsesModule {}
