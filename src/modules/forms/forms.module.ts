import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { AuthModule } from '../auth/index.js';
import { FormCatalogModule } from '../form-catalog/index.js';
import { PrivacyModule } from '../privacy/index.js';
import { SubmissionsModule } from '../submissions/index.js';
import { WebsitesModule } from '../websites/index.js';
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
