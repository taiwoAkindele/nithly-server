import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { MailModule } from '../../platform/mail/mail.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { PasswordMail } from '../auth/password-mail.js';
import { EmailVerification } from './email-verification.service.js';
import { AccountController } from './account.controller.js';
import { AccountService } from './account.service.js';

@Module({
  imports: [AuthModule, AccessModule, AuditModule, MailModule],
  controllers: [AccountController],
  providers: [AccountService, EmailVerification, PasswordMail],
})
export class AccountModule {}
