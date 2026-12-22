import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { PasswordMail } from '../auth/password-mail.js';
import { InvitationsRepository } from './invitations.repository.js';
import { OrganizationsController } from './organizations.controller.js';
import { OrganizationsService } from './organizations.service.js';

@Module({
  imports: [AuthModule, AccessModule, AuditModule],
  controllers: [OrganizationsController],
  providers: [OrganizationsService, PasswordMail, InvitationsRepository],
})
export class OrganizationsModule {}
