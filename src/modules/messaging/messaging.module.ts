import { Module } from '@nestjs/common';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { ErasureModule } from '../../platform/erasure/erasure.module.js';
import { JobsModule } from '../../platform/jobs/jobs.module.js';
import { MailModule } from '../../platform/mail/mail.module.js';
import { SafetyModule } from '../../platform/safety/safety.module.js';
import { CustomerEmail } from './customer-email.js';

import { EmailControl } from './email-control.js';
import { EmailDays } from './email-days.js';
import { EmailHealth } from './email-health.js';
import { EmailOutlet } from './email-outlet.js';
import { EmailPolicy } from './email-policy.js';
import { ProviderReportsController, ReplyAddressController } from './messaging.controller.js';
import { MessagingRecovery } from './messaging-recovery.js';
import { MessagingRepository } from './messaging.repository.js';
import { ProviderReports } from './provider-reports.js';
import { Recipients } from './recipients.js';
import { ReplyAddresses } from './reply-addresses.js';
import { StopLinks } from './stop-links.js';

@Module({
  imports: [AuditModule, JobsModule, ErasureModule, MailModule, SafetyModule],
  controllers: [ProviderReportsController, ReplyAddressController],
  providers: [
    MessagingRepository,
    Recipients,
    EmailDays,
    EmailPolicy,
    EmailOutlet,
    StopLinks,
    ReplyAddresses,
    CustomerEmail,
    ProviderReports,
    EmailControl,
    EmailHealth,
    MessagingRecovery,
  ],
  exports: [CustomerEmail, ReplyAddresses, StopLinks, EmailControl, EmailHealth],
})
export class MessagingModule {}
