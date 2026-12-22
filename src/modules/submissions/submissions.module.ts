import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { JobsModule } from '../../platform/jobs/jobs.module.js';
import { FormCatalogModule } from '../form-catalog/form-catalog.module.js';
import { PrivacyModule } from '../privacy/privacy.module.js';
import { WebsitesModule } from '../websites/websites.module.js';
import { SubmissionsRepository } from './submissions.repository.js';
import { SubmissionService } from './submissions.service.js';

@Module({
  imports: [
    AccessModule,
    AuditModule,
    JobsModule,
    FormCatalogModule,
    WebsitesModule,
    PrivacyModule,
  ],
  providers: [SubmissionService, SubmissionsRepository],
  exports: [SubmissionService, SubmissionsRepository],
})
export class SubmissionsModule {}
