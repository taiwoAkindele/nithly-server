import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { JobsModule } from '../../platform/jobs/jobs.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { FormCatalogModule } from '../form-catalog/form-catalog.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { ResponsesModule } from '../responses/responses.module.js';
import { SubmissionsModule } from '../submissions/submissions.module.js';
import { WebsitesModule } from '../websites/websites.module.js';
import { PersonalDataController, ResponseChangesController } from './personal-data.controller.js';
import { PersonalData } from './personal-data.service.js';

@Module({
  imports: [
    AuthModule,
    AccessModule,
    AuditModule,
    JobsModule,
    FormCatalogModule,
    WebsitesModule,
    SubmissionsModule,
    NotificationsModule,
    ResponsesModule,
  ],
  controllers: [PersonalDataController, ResponseChangesController],
  providers: [PersonalData],
  exports: [PersonalData],
})
export class PersonalDataModule {}
