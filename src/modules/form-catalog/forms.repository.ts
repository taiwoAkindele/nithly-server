import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { FormDefinition, FormDraft } from '@nithly/contracts';
import { Database } from '../../database/database.js';

export type FormStatus = 'draft' | 'live' | 'closed' | 'archived';
/** A form and its editable draft. Published versions live in `form_versions` and never change. */
export type Form = {
  _id: string;
  orgId: string;
  websiteId: string;
  /** A public identifier for hosted and embedded pages. Not a credential. */
  publicId: string;
  name: string;
  status: FormStatus;
  /** The draft being edited. It may be incomplete until it is published or tested. */
  draft: FormDraft;
  /** +1 on every draft edit, so publishing publishes exactly what was previewed. */
  draftRevision: number;
  /** +1 on every change to the form. */
  revision: number;
  currentVersionId?: string;
  currentVersion?: number;
  /**
   * +1 by every accepted submission, inside its transaction. Closing, archiving or publishing
   * also writes this document, so a submission racing one of them conflicts and is checked again.
   */
  intakeSequence?: number;
  /** +1 by every dashboard change, as a lock; never shown to editors. */
  lockSequence?: number;
  /** Members emailed about each new response. Checked again when each email is sent. */
  notifyUserIds?: string[];
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  archivedAt?: Date;
  /** Idempotent create: the caller's key, and a digest of what was asked for with it. */
  operationId: string;
  requestDigest: string;
};
export type FormVersion = {
  _id: string;
  orgId: string;
  websiteId: string;
  formId: string;
  version: number;
  definition: FormDefinition;
  publishedBy: string;
  publishedAt: Date;
  /** When a newer version replaced it. Attempts started before then are still accepted. */
  retiredAt?: Date;
};

/** Index names that callers map duplicate-key errors from. */
export const formIndexes = {
  formPublicId: 'form_public_id',
  formVersion: 'form_version',
  formOperation: 'form_operation',
} as const;

/** Owns `forms`, `form_versions`: their documents and indexes. */
@Injectable()
export class FormsRepository implements OnModuleInit {
  constructor(private readonly database: Database) {}

  get forms() {
    return this.database.collection<Form>('forms');
  }
  get formVersions() {
    return this.database.collection<FormVersion>('form_versions');
  }

  /**
   * Declares the indexes on startup. Keep each definition exactly as it is: MongoDB refuses a
   * changed definition under the same name, and creates a second index under a new one.
   */
  async onModuleInit() {
    await this.database.connect();
    await Promise.all([
      this.forms.createIndex({ publicId: 1 }, { unique: true, name: formIndexes.formPublicId }),
      this.forms.createIndex(
        { orgId: 1, createdBy: 1, operationId: 1 },
        { unique: true, name: formIndexes.formOperation },
      ),
      this.forms.createIndex({ orgId: 1, websiteId: 1, status: 1, updatedAt: -1, _id: -1 }),
      this.forms.createIndex({ orgId: 1, status: 1, updatedAt: -1, _id: -1 }),
      this.formVersions.createIndex(
        { formId: 1, version: 1 },
        { unique: true, name: formIndexes.formVersion },
      ),
    ]);
  }
}
