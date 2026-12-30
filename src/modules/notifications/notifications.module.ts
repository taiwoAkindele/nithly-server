import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { ErasureModule } from '../../platform/erasure/erasure.module.js';
import { JobsModule } from '../../platform/jobs/jobs.module.js';
import { MailModule } from '../../platform/mail/mail.module.js';
import { AuthModule } from '../auth/index.js';
import { FormCatalogModule } from '../form-catalog/index.js';
import { SubmissionsModule } from '../submissions/index.js';
import { WebsitesModule } from '../websites/index.js';
import { DeliveriesRepository } from './deliveries.repository.js';
import { DeliveryRecords } from './delivery-records.js';
import { NotificationsController } from './notifications.controller.js';
import { Notifications } from './notifications.service.js';

@Module({
  imports: [
    AuthModule,
    AccessModule,
    AuditModule,
    JobsModule,
    ErasureModule,
    MailModule,
    FormCatalogModule,
    WebsitesModule,
    SubmissionsModule,
  ],
  controllers: [NotificationsController],
  providers: [Notifications, DeliveriesRepository, DeliveryRecords],
  exports: [Notifications, DeliveryRecords],
})
export class NotificationsModule {}
