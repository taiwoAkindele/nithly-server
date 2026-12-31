import { Module } from '@nestjs/common';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { MailModule } from '../../platform/mail/mail.module.js';
import { SafetyModule } from '../../platform/safety/safety.module.js';
import { AccountRecovery } from './account-recovery.js';
import { AuthModule } from './auth.module.js';
import { PasswordController } from './password-auth.controller.js';
import { PasswordAuth } from './password-auth.service.js';
import { PasswordLinksRepository } from './password-links.repository.js';
import { PasswordMail } from './password-mail.js';

@Module({
  imports: [AuthModule, AuditModule, MailModule, SafetyModule],
  controllers: [PasswordController],
  providers: [PasswordAuth, PasswordMail, PasswordLinksRepository, AccountRecovery],
})
export class PasswordAuthModule {}
