import { Module } from '@nestjs/common';
import { AccessModule } from '../../platform/access/access.module.js';
import { AuditModule } from '../../platform/audit/audit.module.js';
import { ErasureModule } from '../../platform/erasure/erasure.module.js';
import { JobsModule } from '../../platform/jobs/jobs.module.js';
import { SafetyModule } from '../../platform/safety/safety.module.js';
import { AuthModule } from '../auth/index.js';
import { CampaignCatalogModule } from '../campaign-catalog/index.js';
import { FormCatalogModule } from '../form-catalog/index.js';
import { PrivacyModule } from '../privacy/index.js';
import { ResponsesModule } from '../responses/index.js';
import { SubmissionsModule } from '../submissions/index.js';
import { SuppressionsModule } from '../suppressions/index.js';
import { WebsitesModule } from '../websites/index.js';
import { ContactEngagement } from './contact-engagement.js';
import { ContactExports } from './contact-exports.js';
import { ContactExportsController, ContactImportsController } from './contact-files.controller.js';
import { ContactImports } from './contact-imports.js';
import { ContactOrganising } from './contact-organising.js';
import { ContactPresenter } from './contact-presenter.js';
import { ContactRecords } from './contact-records.js';
import { ContactRecovery } from './contact-recovery.js';
import { ContactSync } from './contact-sync.js';
import { ContactTagging } from './contact-tagging.js';
import { ContactUpkeep } from './contact-upkeep.js';
import {
  ContactsController,
  ContactTagsController,
  ContactViewsController,
} from './contacts.controller.js';
import { ContactsRepository } from './contacts.repository.js';
import { CampaignContacts, Contacts } from './contacts.service.js';

@Module({
  imports: [
    AuthModule,
    AccessModule,
    AuditModule,
    JobsModule,
    ErasureModule,
    SafetyModule,
    CampaignCatalogModule,
    FormCatalogModule,
    WebsitesModule,
    PrivacyModule,
    SubmissionsModule,
    ResponsesModule,
    SuppressionsModule,
  ],
  controllers: [
    ContactsController,
    ContactTagsController,
    ContactViewsController,
    ContactExportsController,
    ContactImportsController,
  ],
  providers: [
    ContactsRepository,
    ContactEngagement,
    CampaignContacts,
    ContactRecords,
    ContactRecovery,
    ContactPresenter,
    ContactSync,
    ContactTagging,
    ContactUpkeep,
    ContactOrganising,
    ContactImports,
    ContactExports,
    Contacts,
  ],
  exports: [ContactEngagement, ContactTagging],
})
export class ContactsModule {}
