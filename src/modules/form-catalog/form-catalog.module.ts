import { Module } from '@nestjs/common';
import { FormsRepository } from './forms.repository.js';

/**
 * Forms and their published versions as stored data. Forms (editing), intake, hosted pages,
 * responses and personal data all read them; owning them here keeps those modules acyclic.
 */
@Module({ providers: [FormsRepository], exports: [FormsRepository] })
export class FormCatalogModule {}
