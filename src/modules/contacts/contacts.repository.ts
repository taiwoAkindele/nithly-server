import { Injectable } from '@nestjs/common';
import type {
  contactActivityType,
  ContactFilters,
  ContactProperty,
  ContactSource,
  ContactStatus,
  ContactViewInput,
  ImportOptions,
  ImportProblem,
  importCounts,
  importState,
} from '@nithly/contracts';
import type { z } from 'zod';
import { Database } from '../../database/database.js';
import { type Scope, tenant } from '../../database/tenant-collection.js';
import type { ContactMark } from '../submissions/index.js';

/** A value and where it came from. A member can clear one: the empty value then stands. */
export type StoredValue = {
  value: string;
  by: 'response' | 'member' | 'import';
  /** When it was given: a response's own arrival, not when it was processed. */
  at: Date;
  submissionId?: string;
  formId?: string;
  userId?: string;
  importId?: string;
};
export type StoredValues = Partial<Record<ContactProperty, StoredValue>>;
export type StoredSource = Omit<ContactSource, 'at'> & { at: Date };
export type StoredMarketing = {
  status: 'subscribed' | 'unsubscribed' | 'not_set';
  at?: Date;
  by?: 'form' | 'member' | 'import';
  evidence?: string;
  formId?: string;
  reviewNeeded?: true;
};

/** A person the business is in touch with. At most one per email address in a workspace. */
export type Contact = {
  _id: string;
  orgId: string;
  /** Lower-cased; what tells people apart. Never matched by name, phone, browser or visitor. */
  email?: string;
  values: StoredValues;
  /** Newer answers that differ from what a member or an import entered. */
  suggestions: StoredValues;
  /** The response whose suggestion a member turned down, by property. */
  dismissed?: Partial<Record<ContactProperty, string>>;
  status: ContactStatus;
  ownerId?: string;
  tagIds: string[];
  origin: 'form' | 'manual' | 'import';
  createdBy?: string;
  createdFormId?: string;
  importId?: string;
  /**
   * What its first response counts as. `new`: that response made it. `unknown`: it made it as
   * far as anyone can tell, but earlier records are gone. `added`: a member or an import did.
   * Missing: made before this was recorded, and not gone through yet (`contacts.history`).
   */
  acquisition?: 'new' | 'unknown' | 'added';
  /** Derived from its responses; see `ContactRecords.refresh`. */
  original?: StoredSource;
  latest?: StoredSource;
  formIds: string[];
  websiteIds: string[];
  submissionCount: number;
  marketing: StoredMarketing;
  sortName: string;
  searchTokens: string[];
  createdAt: Date;
  /** The latest response, or work by a member. */
  lastActivityAt: Date;
  /** When a member or import last worked on it. Missing: made by responses alone. */
  workedAt?: Date;
  /** +1 when a member changes its details, so two people editing at once are told. */
  revision: number;
  /** +1 by every change, as a lock. */
  lockSequence: number;
  state: 'active' | 'deleted';
  /** When it was last deleted or brought back, for the safety ledger. */
  stateAt?: Date;
  deletedAt?: Date;
  purgeAt?: Date;
  /** Kept, but not updated, edited, exported or expired. */
  restrictedAt?: Date;
  /** The caller's key for creating it, so a retry creates it once. */
  operationId?: string;
};

/**
 * One line of a contact's timeline: identifiers and labels, never answers. A response's line has
 * a fixed ID (`responseEntryId`), so it exists once however often it is processed.
 */
export type ContactActivityEntry = {
  _id: string;
  orgId: string;
  contactId: string;
  type: z.infer<typeof contactActivityType>;
  at: Date;
  userId?: string;
  submissionId?: string;
  formId?: string;
  websiteId?: string;
  /** Digest of the address the response had when it was linked. */
  emailKey?: string;
  /** Linked by a member, because the response has no email. */
  linked?: true;
  first?: StoredSource;
  converting?: StoredSource;
  /** For a response: whether it made the contact, or came from someone already known. */
  acquisition?: ContactMark;
  responseDeletedAt?: Date;
  noteId?: string;
  changes?: string[];
  assigneeId?: string;
};
export type ContactNote = {
  _id: string;
  orgId: string;
  contactId: string;
  text: string;
  userId: string;
  createdAt: Date;
  editedAt?: Date;
};
export type ContactTag = {
  _id: string;
  orgId: string;
  name: string;
  /** The name lower-cased, unique in the workspace. */
  key: string;
  createdBy: string;
  createdAt: Date;
};
export type StoredContactView = Omit<ContactViewInput, 'filters'> & {
  _id: string;
  orgId: string;
  userId: string;
  filters: ContactFilters;
  createdAt: Date;
  updatedAt: Date;
};
export type StoredImport = {
  _id: string;
  orgId: string;
  userId: string;
  state: z.infer<typeof importState>;
  rows: number;
  /** The headings. Their samples are read from the rows, never kept here. */
  columns: string[];
  options: ImportOptions;
  counts?: z.infer<typeof importCounts>;
  problems: { problem: ImportProblem; rows: number }[];
  processed: number;
  withoutEmail: number;
  createdAt: Date;
  updatedAt: Date;
  finishedAt?: Date;
};
/** A row waiting to be imported, or skipped. Removed by MongoDB a week after the upload. */
export type ImportRow = {
  _id: string;
  orgId: string;
  importId: string;
  /** Its line in the file, counting the headings as line 1. */
  line: number;
  cells: string[];
  /** Digests of every address in it, so erasing a person finds their rows. */
  emailKeys?: string[];
  result?: 'created' | 'updated' | 'unchanged' | 'skipped';
  problem?: ImportProblem;
  expiresAt: Date;
};

/** Index names that callers map duplicate-key errors from. */
export const contactIndexes = {
  email: 'contact_email',
  operation: 'contact_operation',
  tag: 'contact_tag_name',
  runningImport: 'contact_import_running',
} as const;

/** Owns `contacts`, `contact_activity`, `contact_notes`, `contact_tags`, `contact_views`, `contact_imports`, `contact_import_rows`: their documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class ContactsRepository {
  constructor(private readonly database: Database) {}

  contacts(scope: Scope) {
    return tenant(this.database.collection<Contact>('contacts'), scope);
  }
  activity(scope: Scope) {
    return tenant(this.database.collection<ContactActivityEntry>('contact_activity'), scope);
  }
  notes(scope: Scope) {
    return tenant(this.database.collection<ContactNote>('contact_notes'), scope);
  }
  tags(scope: Scope) {
    return tenant(this.database.collection<ContactTag>('contact_tags'), scope);
  }
  views(scope: Scope) {
    return tenant(this.database.collection<StoredContactView>('contact_views'), scope);
  }
  imports(scope: Scope) {
    return tenant(this.database.collection<StoredImport>('contact_imports'), scope);
  }
  importRows(scope: Scope) {
    return tenant(this.database.collection<ImportRow>('contact_import_rows'), scope);
  }
}
