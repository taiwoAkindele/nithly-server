import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { SafetyModule } from '../safety/safety.module.js';
import { DeletionRecovery } from './deletion-recovery.js';
import { DeletionsRepository } from './deletions.repository.js';
import { Deletions } from './deletions.js';
import { Erasure } from './erasure.js';

/** One registry, shared by every module that imports this one. */
@Module({
  imports: [AuditModule, SafetyModule],
  providers: [Erasure, Deletions, DeletionsRepository, DeletionRecovery],
  exports: [Erasure, Deletions],
})
export class ErasureModule {}
