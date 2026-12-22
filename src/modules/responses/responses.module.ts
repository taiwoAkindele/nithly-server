import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { FormCatalogModule } from '../form-catalog/form-catalog.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { SubmissionsModule } from '../submissions/submissions.module.js';
import { WebsitesModule } from '../websites/websites.module.js';
import { ExportTicketsRepository } from './export-tickets.repository.js';
import { ExportsController, ResponsesController } from './responses.controller.js';
import { Responses } from './responses.service.js';

@Module({
  imports: [
    AuthModule,
    AccessModule,
    AuditModule,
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
