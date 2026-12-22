import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { FormCatalogModule } from '../form-catalog/form-catalog.module.js';
import { PrivacyModule } from '../privacy/privacy.module.js';
import { SubmissionsModule } from '../submissions/submissions.module.js';
import { WebsitesModule } from '../websites/websites.module.js';
import { FormsController } from './forms.controller.js';
import { FormsService } from './forms.service.js';

@Module({
  imports: [
    AuthModule,
    AccessModule,
    AuditModule,
    FormCatalogModule,
    WebsitesModule,
    PrivacyModule,
    SubmissionsModule,
  ],
  controllers: [FormsController],
  providers: [FormsService],
  exports: [FormsService],
})
export class FormsModule {}
