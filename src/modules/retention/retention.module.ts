import { Module } from '@nestjs/common';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { JobsModule } from '../../platform/jobs/jobs.module.js';
import { PersonalDataModule } from '../personal-data/personal-data.module.js';
import { SubmissionsModule } from '../submissions/submissions.module.js';
import { RetentionSweep } from './retention.service.js';

@Module({
  imports: [AuditModule, JobsModule, SubmissionsModule, PersonalDataModule],
  providers: [RetentionSweep],
  exports: [RetentionSweep],
})
export class RetentionModule {}
