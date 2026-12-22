import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { PrivacyController } from './privacy.controller.js';
import { PrivacyRepository } from './privacy.repository.js';
import { Privacy } from './privacy.service.js';

@Module({
  imports: [AccessModule, AuditModule, AuthModule],
  controllers: [PrivacyController],
  providers: [Privacy, PrivacyRepository],
  exports: [Privacy, PrivacyRepository],
})
export class PrivacyModule {}
