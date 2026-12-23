import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { PrivacyModule } from '../privacy/index.js';
import { PasswordMail } from '../auth/password-mail.js';
import { InvitationsRepository } from './invitations.repository.js';
import { OrganizationsController } from './organizations.controller.js';
import { OrganizationsService } from './organizations.service.js';
import { SyntheticWorkspace } from './synthetic-workspace.js';

@Module({
  imports: [AuthModule, AccessModule, AuditModule, PrivacyModule],
  controllers: [OrganizationsController],
  providers: [OrganizationsService, PasswordMail, InvitationsRepository, SyntheticWorkspace],
  exports: [SyntheticWorkspace],
})
export class OrganizationsModule {}
