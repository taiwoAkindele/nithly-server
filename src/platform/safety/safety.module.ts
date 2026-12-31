import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { Continuity } from './continuity.js';
import { LedgerCopy } from './ledger-copy.js';
import { LedgerRepository } from './ledger.repository.js';
import { Recovery } from './recovery.js';
import { SafetyHealth } from './safety-health.js';
import { SafetyRepository } from './safety.repository.js';

@Module({
  imports: [AuditModule],
  providers: [SafetyRepository, LedgerRepository, Continuity, LedgerCopy, Recovery, SafetyHealth],
  exports: [Continuity, LedgerCopy, LedgerRepository, Recovery, SafetyHealth],
})
export class SafetyModule {}
