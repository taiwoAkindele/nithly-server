import { Module } from '@nestjs/common';
import { SafetyModule } from '../../platform/safety/safety.module.js';
import { FormCatalog } from './form-catalog.js';
import { FormRecovery } from './form-recovery.js';
import { FormsRepository } from './forms.repository.js';

/**
 * Forms and their published versions as stored data. Forms (editing) and hosted pages, in the
 * same context, use the repository; intake, responses, notifications and personal data use
 * FormCatalog. Owning them here keeps those modules acyclic.
 */
@Module({
  imports: [SafetyModule],
  providers: [FormsRepository, FormCatalog, FormRecovery],
  exports: [FormsRepository, FormCatalog],
})
export class FormCatalogModule {}
