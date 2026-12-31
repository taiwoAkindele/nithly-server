import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { SafetyModule } from '../../platform/safety/safety.module.js';
import { AuthModule } from '../auth/index.js';
import { CollectionGate } from './collection-gate.js';
import { CollectionRecovery } from './collection-recovery.js';
import { PrivacyController } from './privacy.controller.js';
import { PrivacyRepository } from './privacy.repository.js';
import { Privacy } from './privacy.service.js';

@Module({
  imports: [AccessModule, AuditModule, AuthModule, SafetyModule],
  controllers: [PrivacyController],
  providers: [Privacy, PrivacyRepository, CollectionGate, CollectionRecovery],
  exports: [Privacy, CollectionGate],
})
export class PrivacyModule {}
