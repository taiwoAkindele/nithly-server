import { Module } from '@nestjs/common';
import { FormCatalog } from './form-catalog.js';
import { FormsRepository } from './forms.repository.js';

/**
 * Forms and their published versions as stored data. Forms (editing) and hosted pages, in the
 * same context, use the repository; intake, responses, notifications and personal data use
 * FormCatalog. Owning them here keeps those modules acyclic.
 */
@Module({ providers: [FormsRepository, FormCatalog], exports: [FormsRepository, FormCatalog] })
export class FormCatalogModule {}
