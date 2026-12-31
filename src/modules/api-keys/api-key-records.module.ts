import { Module } from '@nestjs/common';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { SafetyModule } from '../../platform/safety/safety.module.js';
import { ApiKeyRecords } from './api-key-records.js';
import { ApiKeyRecovery } from './api-key-recovery.js';
import { ApiKeysRepository } from './api-keys.repository.js';

@Module({
  imports: [AuditModule, SafetyModule],
  providers: [ApiKeyRecords, ApiKeysRepository, ApiKeyRecovery],
  exports: [ApiKeyRecords, ApiKeysRepository],
})
export class ApiKeyRecordsModule {}
