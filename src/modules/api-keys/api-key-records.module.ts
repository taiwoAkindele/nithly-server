import { Module } from '@nestjs/common';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { ApiKeyRecords } from './api-key-records.js';
import { ApiKeysRepository } from './api-keys.repository.js';

@Module({
  imports: [AuditModule],
  providers: [ApiKeyRecords, ApiKeysRepository],
  exports: [ApiKeyRecords, ApiKeysRepository],
})
export class ApiKeyRecordsModule {}
