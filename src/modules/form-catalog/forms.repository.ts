import { Injectable } from '@nestjs/common';
import type { ContactMapping, FormDefinition, FormDraft } from '@nithly/contracts';
import { Database } from '../../database/database.js';
import { type Scope, tenant } from '../../database/tenant-collection.js';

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
  /** The draft's contact mapping, beside it rather than in it (see `contactMapping`). */
  contactMapping?: ContactMapping;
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
  /** As published. Missing: never set, so only what question types say (`effectiveMapping`). */
  contactMapping?: ContactMapping;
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

/** Owns `forms`, `form_versions`: their documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class FormsRepository {
  constructor(private readonly database: Database) {}

  forms(scope: Scope) {
    return tenant(this.database.collection<Form>('forms'), scope);
  }
  formVersions(scope: Scope) {
    return tenant(this.database.collection<FormVersion>('form_versions'), scope);
  }
}
