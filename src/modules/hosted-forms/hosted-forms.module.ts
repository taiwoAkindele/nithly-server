import { Module } from '@nestjs/common';
import { FormCatalogModule } from '../form-catalog/form-catalog.module.js';
import { PrivacyModule } from '../privacy/privacy.module.js';
import { SubmissionsModule } from '../submissions/submissions.module.js';
import { WebsitesModule } from '../websites/websites.module.js';
import { PublicSubmissions } from './hosted-forms.controller.js';
import { HostedForms } from './hosted-forms.service.js';

@Module({
  imports: [FormCatalogModule, WebsitesModule, PrivacyModule, SubmissionsModule],
  controllers: [PublicSubmissions],
  providers: [HostedForms],
  exports: [HostedForms],
})
export class HostedFormsModule {}
