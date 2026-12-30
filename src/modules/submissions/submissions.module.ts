import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { ErasureModule } from '../../platform/erasure/erasure.module.js';
import { JobsModule } from '../../platform/jobs/jobs.module.js';
import { FormCatalogModule } from '../form-catalog/index.js';
import { ApiKeyRecordsModule } from '../api-keys/index.js';
import { PrivacyModule } from '../privacy/index.js';
import { WebsitesModule } from '../websites/index.js';
import { AnalyticsModule } from '../analytics/index.js';
import { ConsentRecords } from './consent-records.js';
import { ConversionRecords } from './conversion-records.js';
import { ResponseErasure } from './response-erasure.js';
import { ResponseRecords } from './response-records.js';
import { SubmissionsRepository } from './submissions.repository.js';
import { SubmissionService } from './submissions.service.js';
import { VisitUpkeep } from './visit-upkeep.js';

@Module({
  imports: [
    AccessModule,
    AuditModule,
    JobsModule,
    ErasureModule,
    FormCatalogModule,
    ApiKeyRecordsModule,
    WebsitesModule,
    PrivacyModule,
    AnalyticsModule,
  ],
  providers: [
    SubmissionService,
    SubmissionsRepository,
    ResponseRecords,
    ConsentRecords,
    ConversionRecords,
    ResponseErasure,
    VisitUpkeep,
  ],
  // The repository is for the responses context (responses, personal data, retention).
  exports: [
    SubmissionService,
    SubmissionsRepository,
    ResponseRecords,
    ConsentRecords,
    ConversionRecords,
  ],
})
export class SubmissionsModule {}
