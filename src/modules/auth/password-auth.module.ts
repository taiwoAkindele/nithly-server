import { Module } from '@nestjs/common';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { AuthModule } from './auth.module.js';
import { PasswordController } from './password-auth.controller.js';
import { PasswordAuth } from './password-auth.service.js';
import { PasswordLinksRepository } from './password-links.repository.js';
import { PasswordMail } from './password-mail.js';

@Module({
  imports: [AuthModule, AuditModule],
  controllers: [PasswordController],
  providers: [PasswordAuth, PasswordMail, PasswordLinksRepository],
})
export class PasswordAuthModule {}
