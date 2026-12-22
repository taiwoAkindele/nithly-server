import { Module } from '@nestjs/common';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { DomainRecovery } from './domain-recovery.service.js';
import { WebsitesModule } from './websites.module.js';

@Module({
  imports: [AuditModule, WebsitesModule],
  providers: [DomainRecovery],
  exports: [DomainRecovery],
})
export class DomainRecoveryModule {}
