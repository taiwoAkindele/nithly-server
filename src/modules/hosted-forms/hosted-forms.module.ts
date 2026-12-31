import { Module } from '@nestjs/common';
import { AutomationModule } from '../automation/index.js';
import { FormCatalogModule } from '../form-catalog/index.js';
import { PrivacyModule } from '../privacy/index.js';
import { SubmissionsModule } from '../submissions/index.js';
import { WebsitesModule } from '../websites/index.js';
import { PublicSubmissions } from './hosted-forms.controller.js';
import { HostedForms } from './hosted-forms.service.js';

@Module({
  imports: [FormCatalogModule, WebsitesModule, PrivacyModule, SubmissionsModule, AutomationModule],
  controllers: [PublicSubmissions],
  providers: [HostedForms],
  exports: [HostedForms],
})
export class HostedFormsModule {}
