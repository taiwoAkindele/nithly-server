import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { JobsModule } from '../../platform/jobs/jobs.module.js';
import { Mailer } from '../../platform/mail/mail.js';
import { AuthModule } from '../auth/auth.module.js';
import { FormCatalogModule } from '../form-catalog/form-catalog.module.js';
import { SubmissionsModule } from '../submissions/submissions.module.js';
import { WebsitesModule } from '../websites/websites.module.js';
import { DeliveriesRepository } from './deliveries.repository.js';
import { NotificationsController } from './notifications.controller.js';
import { Notifications } from './notifications.service.js';

@Module({
  imports: [
    AuthModule,
    AccessModule,
    AuditModule,
    JobsModule,
    FormCatalogModule,
    WebsitesModule,
    SubmissionsModule,
  ],
  controllers: [NotificationsController],
  providers: [Notifications, Mailer, DeliveriesRepository],
  exports: [Notifications, DeliveriesRepository],
})
export class NotificationsModule {}
