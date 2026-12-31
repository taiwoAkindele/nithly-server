import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { JobsModule } from '../../platform/jobs/jobs.module.js';
import { MailModule } from '../../platform/mail/mail.module.js';
import { SafetyModule } from '../../platform/safety/safety.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { PasswordMail } from '../auth/password-mail.js';
import { InvitationsRepository } from './invitations.repository.js';
import { OrganizationsController } from './organizations.controller.js';
import { OrganizationsService } from './organizations.service.js';
import { SyntheticWorkspace } from './synthetic-workspace.js';
import { TeamRecovery } from './team-recovery.js';

@Module({
  imports: [AuthModule, AccessModule, AuditModule, JobsModule, MailModule, SafetyModule],
  controllers: [OrganizationsController],
  providers: [
    OrganizationsService,
    PasswordMail,
    InvitationsRepository,
    SyntheticWorkspace,
    TeamRecovery,
  ],
  exports: [SyntheticWorkspace],
})
export class OrganizationsModule {}
