import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { ErasureModule } from '../../platform/erasure/erasure.module.js';
import { JobsModule } from '../../platform/jobs/jobs.module.js';
import { AuthModule } from '../auth/index.js';
import { FormCatalogModule } from '../form-catalog/index.js';
import { NotificationsModule } from '../notifications/index.js';
import { ResponsesModule } from '../responses/responses.module.js';
import { SubmissionsModule } from '../submissions/index.js';
import { SuppressionsModule } from '../suppressions/index.js';
import { WebsitesModule } from '../websites/index.js';
import { PersonalDataController, ResponseChangesController } from './personal-data.controller.js';
import { PersonalData } from './personal-data.service.js';

@Module({
  imports: [
    AuthModule,
    AccessModule,
    AuditModule,
    JobsModule,
    ErasureModule,
    FormCatalogModule,
    WebsitesModule,
    SubmissionsModule,
    NotificationsModule,
    ResponsesModule,
    SuppressionsModule,
  ],
  controllers: [PersonalDataController, ResponseChangesController],
  providers: [PersonalData],
  exports: [PersonalData],
})
export class PersonalDataModule {}
