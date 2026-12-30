import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import {
  type ContactImport,
  contactLimits,
  type ContactProperty,
  contactPropertyKeys,
  type ImportOptions,
  type ImportProblem,
  type ImportTarget,
  isPhone,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { ClientSession } from 'mongodb';
import { z } from 'zod';
import { CsvRefused, csvHeaders, csvLine, csvStart, readCsv } from '../../common/csv.js';
import { normalised } from '../../common/text.js';
import { ApiException } from '../../common/http.js';
import { UsersRepository } from '../../core/users.repository.js';
import { Database, duplicateKey, duplicateOn } from '../../database/database.js';
import { AccessService } from '../../platform/access/access.service.js';
import { crossTenant, systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { GiveUp, type JobContext, JobQueue } from '../../platform/jobs/job-queue.js';
import { JobRunner } from '../../platform/jobs/job-runner.js';
import { ConsentRecords } from '../submissions/index.js';
import { Suppressions } from '../suppressions/index.js';
import { ContactRecords } from './contact-records.js';
import { emailKeyOf, identifiable, sameValue, tidy } from './contact-text.js';
import {
  contactIndexes,
  ContactsRepository,
  type ImportRow,
  type StoredImport,
  type StoredValues,
} from './contacts.repository.js';

export const importJob = 'contacts.import';
const attempts = 8;
const rowsKeptDays = 7;
const inserted = 1_000;
const batch = 100;
const shown = 10;
/** An import that has written nothing for this long lost its job for good. */
const stuckMs = 24 * 60 * 60_000;
const minuteMs = 60_000;

const importMissing = () => new ApiException(404, 'not_found', 'Import not found.');
const invalidFile = (message: string) =>
  new ApiException(422, 'import_invalid', message, { file: message });
const refusals: Record<CsvRefused['reason'], string> = {
  encoding: 'This file isn’t UTF-8 text. Save it as “CSV UTF-8” and try again.',
  quotes: 'A quotation mark in this file is never closed. Export it again as CSV.',
  rows: `A file can have ${contactLimits.importRows.toLocaleString('en')} rows. Split it and import each part.`,
  columns: `A file can have ${contactLimits.importColumns} columns. Remove those you don’t need.`,
  cell: 'A cell in this file is too long to be a contact’s detail. Remove that column.',
  empty: 'This file has no rows under its headings.',
};

/** What people call each column. Compared without case, accents, spaces or punctuation. */
const headings: Record<ImportTarget, readonly string[]> = {
  email: ['email', 'emailaddress', 'mail', 'workemail', 'contactemail'],
  fullName: ['name', 'fullname', 'contactname', 'customername', 'contact'],
  firstName: ['firstname', 'givenname', 'forename'],
  lastName: ['lastname', 'surname', 'familyname'],
  phone: [
    'phone',
    'phonenumber',
    'mobile',
    'mobilenumber',
    'telephone',
    'tel',
    'whatsapp',
    'phoneno',
  ],
  company: ['company', 'companyname', 'organisation', 'organization', 'business', 'businessname'],
  jobTitle: ['jobtitle', 'title', 'role', 'position'],
  tags: ['tags', 'tag', 'labels'],
};
export const suggestMapping = (columns: readonly string[]): ImportOptions['mapping'] => {
  const plain = columns.map((heading) => normalised(heading).replace(/[^a-z0-9]/gu, ''));
  const taken = new Set<number>();
  return Object.fromEntries(
    Object.entries(headings).flatMap(([target, names]) => {
      const index = plain.findIndex((heading, at) => !taken.has(at) && names.includes(heading));
      if (index < 0) {
        return [];
      }
      taken.add(index);
      return [[target, index]];
    }),
  );
};

const parseFile = (bytes: Uint8Array) => {
  try {
    return readCsv(bytes, {
      rows: contactLimits.importRows,
      columns: contactLimits.importColumns,
      cell: contactLimits.importCell,
    });
  } catch (error) {
    throw error instanceof CsvRefused ? invalidFile(refusals[error.reason]) : error;
  }
};

const address = z.email().max(254);
type ReadRow =
  | { ok: false; problem: ImportProblem; email?: string }
  | {
      ok: true;
      email: string | undefined;
      values: Partial<Record<ContactProperty, string>>;
      tags: string[];
    };

/** What one row says, or why it can't be used. */
export const readRow = (cells: readonly string[], mapping: ImportOptions['mapping']): ReadRow => {
  const cell = (target: ImportTarget) => {
    const index = mapping[target];
    return index === undefined ? '' : (cells[index] ?? '').trim();
  };
  const email = cell('email').toLowerCase();
  if (email && !address.safeParse(email).success) {
    return { ok: false, problem: 'invalid_email' };
  }
  const known = email ? { email } : {};
  const values: Partial<Record<ContactProperty, string>> = {};
  for (const key of contactPropertyKeys) {
    const text = cell(key);
    if (!text) {
      continue;
    }
    if (text.length > contactLimits.value) {
      return { ok: false, problem: 'too_long', ...known };
    }
    // Spreadsheets write an apostrophe before a number they shouldn't calculate with.
    const value = tidy(key === 'phone' ? text.replace(/^'/u, '') : text);
    if (key === 'phone' && !isPhone(value)) {
      return { ok: false, problem: 'invalid_phone', ...known };
    }
    values[key] = value;
  }
  const tags = [
    ...new Map(
      cell('tags')
        .split(/[;,|]/u)
        .map((name) => tidy(name))
        .filter(Boolean)
        .map((name) => [normalised(name), name]),
    ).values(),
  ];
  if (tags.some((name) => name.length > contactLimits.tagName)) {
    return { ok: false, problem: 'too_long', ...known };
  }
  if (!email && !values.phone && !values.fullName && !values.firstName && !values.lastName) {
    return { ok: false, problem: 'no_identity' };
  }
  return { ok: true, email: email || undefined, values, tags };
};

/**
 * Rows whose address an earlier row already has: only the first is imported. An imported row was
 * emptied but keeps its address's digest, so an import that continues reaches the same answer.
 */
const repeats = (rows: readonly ImportRow[], mapping: ImportOptions['mapping']) => {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const { _id, orgId, cells, emailKeys, result } of rows) {
    if (result && result !== 'skipped') {
      emailKeys?.forEach((key) => seen.add(key));
      continue;
    }
    const read = readRow(cells, mapping);
    if (read.ok && read.email) {
      const key = emailKeyOf(orgId, read.email);
      if (seen.has(key)) {
        repeated.add(_id);
      }
      seen.add(key);
    }
  }
  return repeated;
};

const emptyCounts = () => ({ created: 0, updated: 0, unchanged: 0, skipped: 0 });

/**
 * Importing contacts from a CSV file: upload, match the columns, check what would happen, run.
 *
 * The file itself isn't kept. Its rows wait in the database for a week at most, and each is
 * emptied once imported. A job imports them in batches; a batch and its results commit
 * together, so an import that is interrupted continues where it stopped and never repeats a row.
 */
@Injectable()
export class ContactImports implements OnModuleInit {
  constructor(
    private readonly repository: ContactsRepository,
    private readonly records: ContactRecords,
    private readonly consents: ConsentRecords,
    private readonly suppressions: Suppressions,
    private readonly usersRepository: UsersRepository,
    private readonly db: Database,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly jobs: JobQueue,
    private readonly runner: JobRunner,
  ) {}

  onModuleInit() {
    this.runner.register(
      importJob,
      async ({ orgId, payload, maxAttempts }, { attempt, signal, progress }) => {
        const importId = payload['importId'];
        if (!orgId || typeof importId !== 'string') {
          throw new GiveUp('invalid_payload');
        }
        const scope = systemScope(orgId, 'job');
        try {
          await this.run(scope, importId, signal, progress);
        } catch (error) {
          if (attempt >= maxAttempts && !signal.aborted) {
            await this.fail(scope, importId);
          }
          throw error;
        }
      },
      { backoffBaseMs: 5_000, backoffMaxMs: 10 * minuteMs },
    );
  }

  /**
   * Reads the uploaded file. Called with the request itself: the permission is checked before
   * any of the body is read, and reading stops at the size limit.
   */
  async upload(orgId: string, userId: string, request: Request): Promise<ContactImport> {
    const scope = await this.access.require(orgId, userId, 'contacts.import');
    if (!request.is('text/csv')) {
      throw invalidFile('Choose a CSV file.');
    }
    const parsed = parseFile(await readBody(request));
    const now = new Date();
    const _id = randomUUID();
    const expiresAt = new Date(now.getTime() + rowsKeptDays * 86_400_000);
    const rows = parsed.rows.map(({ line, cells }): ImportRow => {
      const emailKeys = cells
        .map((cell) => cell.trim().toLowerCase())
        .filter((cell) => cell.includes('@'))
        .map((cell) => emailKeyOf(orgId, cell));
      return {
        _id: randomUUID(),
        orgId,
        importId: _id,
        line,
        cells,
        ...(emailKeys.length > 0 && { emailKeys: [...new Set(emailKeys)] }),
        expiresAt,
      };
    });
    const stored: StoredImport = {
      _id,
      orgId,
      userId,
      state: 'uploaded',
      rows: rows.length,
      columns: parsed.headings.map((heading) => tidy(heading).slice(0, 100)),
      options: {
        mapping: suggestMapping(parsed.headings),
        existing: 'fill',
        tagIds: [],
        marketing: null,
      },
      problems: [],
      processed: 0,
      withoutEmail: 0,
      createdAt: now,
      updatedAt: now,
    };
    // The rows first: an import that can be opened always has all of them.
    for (let at = 0; at < rows.length; at += inserted) {
      await this.repository.importRows(scope).insertMany(rows.slice(at, at + inserted));
    }
    await this.repository.imports(scope).insertOne(stored);
    return this.view(scope, stored);
  }

  private async view(scope: WorkspaceScope, stored: StoredImport): Promise<ContactImport> {
    const samples =
      stored.state === 'uploaded' || stored.state === 'checked'
        ? await this.repository
            .importRows(scope)
            .find({ importId: stored._id }, { sort: { line: 1 }, limit: 3 })
            .toArray()
        : [];
    const user = await this.usersRepository.users.findOne(
      { _id: stored.userId },
      { projection: { email: 1, firstName: 1, lastName: 1 } },
    );
    const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim();
    return {
      id: stored._id,
      state: stored.state,
      rows: stored.rows,
      columns: stored.columns.map((heading, index) => ({
        heading,
        samples: samples.map(({ cells }) => (cells[index] ?? '').slice(0, 80)),
      })),
      options: stored.options,
      counts: stored.counts ?? null,
      problems: stored.problems,
      processed: stored.processed,
      withoutEmail: stored.withoutEmail,
      createdAt: stored.createdAt.toISOString(),
      createdBy: user ? { id: user._id, name: name || null, email: user.email } : null,
      finishedAt: stored.finishedAt?.toISOString() ?? null,
    };
  }

  private async find(scope: WorkspaceScope, importId: string) {
    const stored = await this.repository.imports(scope).findOne({ _id: importId });
    if (!stored) {
      throw importMissing();
    }
    return stored;
  }

  async get(orgId: string, userId: string, importId: string) {
    const scope = await this.access.require(orgId, userId, 'contacts.import');
    return this.view(scope, await this.find(scope, importId));
  }

  /** The latest imports that ran, or are running. */
  async list(orgId: string, userId: string) {
    const scope = await this.access.require(orgId, userId, 'contacts.import');
    const stored = await this.repository
      .imports(scope)
      .find(
        { state: { $in: ['running', 'finished', 'failed'] } },
        { sort: { createdAt: -1 }, limit: shown },
      )
      .toArray();
    return Promise.all(stored.map((item) => this.view(scope, item)));
  }

  private rowsOf(scope: WorkspaceScope, importId: string) {
    return this.repository
      .importRows(scope)
      .find({ importId }, { sort: { line: 1 }, limit: contactLimits.importRows })
      .toArray();
  }

  /** Saves the choices and works out what the import would do. Changes no contact. */
  async check(orgId: string, userId: string, importId: string, options: ImportOptions) {
    const scope = await this.access.require(orgId, userId, 'contacts.import');
    const stored = await this.find(scope, importId);
    if (stored.state !== 'uploaded' && stored.state !== 'checked') {
      throw new ApiException(409, 'conflict', 'This import already ran.');
    }
    const used = Object.values(options.mapping);
    if (used.some((index) => index >= stored.columns.length) || new Set(used).size < used.length) {
      throw new ApiException(422, 'validation_failed', 'Use each column once.', {
        mapping: 'Use each column once.',
      });
    }
    const identity = ['email', 'phone', 'fullName', 'firstName', 'lastName'] as const;
    if (!identity.some((target) => options.mapping[target] !== undefined)) {
      const message = 'Choose the column with the email, name or phone number.';
      throw new ApiException(422, 'validation_failed', message, { mapping: message });
    }
    const tags = new Set(
      (
        await this.repository
          .tags(scope)
          .find({ _id: { $in: options.tagIds } }, { projection: { _id: 1 } })
          .toArray()
      ).map(({ _id }) => _id),
    );
    if (options.tagIds.some((id) => !tags.has(id))) {
      throw new ApiException(422, 'validation_failed', 'One of these tags was deleted.', {
        tagIds: 'One of these tags was deleted. Choose again.',
      });
    }
    const rows = await this.rowsOf(scope, importId);
    if (rows.length === 0) {
      throw invalidFile('This file is no longer kept. Upload it again.');
    }
    const repeated = repeats(rows, options.mapping);
    const counts = emptyCounts();
    const problems = new Map<ImportProblem, number>();
    const skip = (problem: ImportProblem) => {
      counts.skipped += 1;
      problems.set(problem, (problems.get(problem) ?? 0) + 1);
    };
    let withoutEmail = 0;
    for (let at = 0; at < rows.length; at += inserted) {
      const read = rows.slice(at, at + inserted).map((row) => ({
        id: row._id,
        row: readRow(row.cells, options.mapping),
      }));
      const emails = read.flatMap(({ row }) => (row.ok && row.email ? [row.email] : []));
      const existing = new Map(
        (
          await this.repository
            .contacts(scope)
            .find(
              { email: { $in: emails } },
              { projection: { email: 1, values: 1, restrictedAt: 1, state: 1 } },
            )
            .toArray()
        ).map((contact) => [contact.email, contact]),
      );
      for (const { id, row } of read) {
        if (!row.ok) {
          skip(row.problem);
        } else if (repeated.has(id)) {
          skip('repeated');
        } else if (!row.email) {
          withoutEmail += 1;
          counts.created += 1;
        } else {
          const contact = existing.get(row.email);
          if (!contact) {
            counts.created += 1;
          } else if (contact.restrictedAt) {
            skip('restricted');
          } else if (
            contact.state === 'deleted' ||
            row.tags.length > 0 ||
            options.tagIds.length > 0 ||
            options.marketing ||
            changesTo(contact.values, row.values, options.existing).length > 0
          ) {
            counts.updated += 1;
          } else {
            counts.unchanged += 1;
          }
        }
      }
    }
    const updated = await this.repository.imports(scope).findOneAndUpdate(
      { _id: importId, state: { $in: ['uploaded', 'checked'] } },
      {
        $set: {
          state: 'checked',
          options,
          counts,
          problems: sorted(problems),
          withoutEmail,
          updatedAt: new Date(),
        },
      },
      { returnDocument: 'after' },
    );
    if (!updated) {
      throw new ApiException(409, 'conflict', 'This import already ran.');
    }
    return this.view(scope, updated);
  }

  /** Starts a checked import. One runs at a time in a workspace. */
  async start(orgId: string, userId: string, importId: string) {
    const now = new Date();
    const started = await this.db
      .transaction(async (session) => {
        const scope = await this.access.require(orgId, userId, 'contacts.import', {
          session,
          lock: true,
        });
        const stored = await this.repository.imports(scope).findOneAndUpdate(
          { _id: importId, state: 'checked' },
          {
            $set: {
              state: 'running',
              counts: emptyCounts(),
              problems: [],
              processed: 0,
              updatedAt: now,
            },
          },
          { session, returnDocument: 'after' },
        );
        if (!stored) {
          return { scope, stored: null };
        }
        await this.jobs.enqueue(session, {
          key: `${importJob}:${importId}`,
          type: importJob,
          orgId,
          payload: { importId },
          maxAttempts: attempts,
        });
        return { scope, stored };
      })
      .catch((error: unknown) => {
        throw duplicateOn(error, contactIndexes.runningImport)
          ? new ApiException(
              409,
              'import_running',
              'Another import is running. Start this one when it finishes.',
            )
          : error;
      });
    const stored = started.stored ?? (await this.find(started.scope, importId));
    if (stored.state === 'uploaded') {
      throw new ApiException(409, 'conflict', 'Check the import before starting it.');
    }
    // Already started: pressing the button twice starts it once.
    return this.view(started.scope, stored);
  }

  /** Throws away a file that was never imported. */
  async discard(orgId: string, userId: string, importId: string) {
    const scope = await this.access.require(orgId, userId, 'contacts.import');
    const { deletedCount } = await this.repository
      .imports(scope)
      .deleteOne({ _id: importId, state: { $in: ['uploaded', 'checked'] } });
    if (deletedCount === 0) {
      await this.find(scope, importId);
      throw new ApiException(409, 'conflict', 'This import already ran.');
    }
    await this.repository.importRows(scope).deleteMany({ importId });
    return { ok: true as const };
  }

  /** The rows that weren't imported, as they were in the file, with the reason. */
  async skipped(orgId: string, userId: string, importId: string, response: Response) {
    const scope = await this.access.require(orgId, userId, 'contacts.import');
    const stored = await this.find(scope, importId);
    const rows = await this.repository
      .importRows(scope)
      .find({ importId, result: 'skipped' }, { sort: { line: 1 }, limit: contactLimits.importRows })
      .toArray();
    const reasons: Record<ImportProblem, string> = {
      no_identity: 'No email, name or phone number',
      invalid_email: 'The email isn’t valid',
      invalid_phone: 'The phone number isn’t valid',
      too_long: 'A value is too long',
      repeated: 'The email is already in an earlier row',
      restricted: 'Processing is restricted for this contact',
      tag_limit: 'There are too many tags',
    };
    csvHeaders(response, 'skipped-rows.csv');
    response.end(
      csvStart +
        csvLine(['Line', 'Reason', ...stored.columns]) +
        rows
          .map(({ line, cells, problem }) =>
            csvLine([
              String(line),
              problem ? reasons[problem] : '',
              ...stored.columns.map((_, index) => cells[index] ?? ''),
            ]),
          )
          .join(''),
    );
  }

  private async fail(scope: WorkspaceScope, importId: string) {
    const now = new Date();
    await this.repository
      .imports(scope)
      .updateOne(
        { _id: importId, state: 'running' },
        { $set: { state: 'failed', updatedAt: now, finishedAt: now } },
      );
  }

  /** Frees a workspace whose import lost its job, so another can start. */
  async releaseStuck(now: Date) {
    const { modifiedCount } = await this.repository
      .imports(crossTenant('retention_sweep'))
      .updateMany(
        { state: 'running', updatedAt: { $lt: new Date(now.getTime() - stuckMs) } },
        { $set: { state: 'failed', updatedAt: now, finishedAt: now } },
      );
    return modifiedCount;
  }

  /** Imports what is left of a running import, in batches. */
  async run(
    scope: WorkspaceScope,
    importId: string,
    signal?: AbortSignal,
    progress?: JobContext['progress'],
  ) {
    const stored = await this.repository.imports(scope).findOne({ _id: importId });
    if (stored?.state !== 'running') {
      return;
    }
    const rows = await this.rowsOf(scope, importId);
    const repeated = repeats(rows, stored.options.mapping);
    const waiting = rows.filter(({ result }) => !result).map(({ _id }) => _id);
    for (let at = 0; at < waiting.length; at += batch) {
      if (signal?.aborted) {
        throw new Error('The import was interrupted.');
      }
      progress?.(at, waiting.length);
      const ids = waiting.slice(at, at + batch);
      const work = () =>
        this.db.transaction((session) => this.importBatch(scope, stored, ids, repeated, session));
      await work().catch((error: unknown) => {
        // A form made one of these contacts, or a member one of these tags, at the same moment.
        if (duplicateKey(error)) {
          return work();
        }
        throw error;
      });
    }
    const now = new Date();
    await this.db.transaction(async (session) => {
      const finished = await this.repository
        .imports(scope)
        .findOneAndUpdate(
          { _id: importId, state: 'running' },
          { $set: { state: 'finished', updatedAt: now, finishedAt: now } },
          { session, returnDocument: 'after' },
        );
      if (finished) {
        await this.audit.record(session, {
          scope: 'workspace',
          orgId: scope.orgId,
          actorUserId: stored.userId,
          action: 'contacts.imported',
          resource: { type: 'workspace', id: scope.orgId },
          requestId: importId,
          details: { ...(finished.counts ?? emptyCounts()) },
        });
      }
    });
  }

  private async importBatch(
    scope: WorkspaceScope,
    stored: StoredImport,
    ids: string[],
    repeated: ReadonlySet<string>,
    session: ClientSession,
  ) {
    const rows = await this.repository
      .importRows(scope)
      .find({ _id: { $in: ids }, result: { $exists: false } }, { session, sort: { line: 1 } })
      .toArray();
    const counts = emptyCounts();
    const problems = new Map<ImportProblem, number>();
    const tags = await this.tagIds(scope, stored, rows, session);
    for (const row of rows) {
      const read = readRow(row.cells, stored.options.mapping);
      const outcome = !read.ok
        ? read.problem
        : repeated.has(row._id)
          ? 'repeated'
          : await this.importRow(scope, stored, read, tags, session);
      const done = outcome === 'created' || outcome === 'updated' || outcome === 'unchanged';
      // Written even when skipped, so erasing the person at this moment conflicts with the batch.
      await this.repository.importRows(scope).updateOne(
        { _id: row._id },
        done
          ? {
              $set: {
                result: outcome,
                cells: [],
                emailKeys: read.ok && read.email ? [emailKeyOf(scope.orgId, read.email)] : [],
              },
            }
          : { $set: { result: 'skipped', problem: outcome } },
        { session },
      );
      if (done) {
        counts[outcome] += 1;
      } else {
        counts.skipped += 1;
        problems.set(outcome, (problems.get(outcome) ?? 0) + 1);
      }
    }
    const current = await this.repository
      .imports(scope)
      .findOne({ _id: stored._id }, { session, projection: { problems: 1 } });
    for (const { problem, rows: count } of current?.problems ?? []) {
      problems.set(problem, (problems.get(problem) ?? 0) + count);
    }
    await this.repository.imports(scope).updateOne(
      { _id: stored._id },
      {
        $inc: {
          processed: rows.length,
          'counts.created': counts.created,
          'counts.updated': counts.updated,
          'counts.unchanged': counts.unchanged,
          'counts.skipped': counts.skipped,
        },
        $set: { problems: sorted(problems), updatedAt: new Date() },
      },
      { session },
    );
  }

  /** The workspace's tags by name, with those the rows name first made where missing. */
  private async tagIds(
    scope: WorkspaceScope,
    stored: StoredImport,
    rows: readonly ImportRow[],
    session: ClientSession,
  ) {
    const names = new Map<string, string>();
    for (const { cells } of rows) {
      const read = readRow(cells, stored.options.mapping);
      for (const name of read.ok ? read.tags : []) {
        names.set(normalised(name), name);
      }
    }
    if (names.size === 0) {
      return new Map<string, string>();
    }
    const tags = this.repository.tags(scope);
    const existing = await tags.find({}, { session, limit: contactLimits.workspaceTags }).toArray();
    const found = new Map(existing.map(({ key, _id }) => [key, _id]));
    let room = contactLimits.workspaceTags - existing.length;
    for (const [key, name] of names) {
      if (!found.has(key) && room > 0) {
        const _id = randomUUID();
        await tags.insertOne(
          {
            _id,
            orgId: scope.orgId,
            name,
            key,
            createdBy: stored.userId,
            createdAt: new Date(),
          },
          { session },
        );
        found.set(key, _id);
        room -= 1;
      }
    }
    return found;
  }

  private async importRow(
    scope: WorkspaceScope,
    { _id: importId, userId, options }: StoredImport,
    row: Extract<ReadRow, { ok: true }>,
    tags: ReadonlyMap<string, string>,
    session: ClientSession,
  ): Promise<'created' | 'updated' | 'unchanged' | ImportProblem> {
    const at = new Date();
    const wanted = row.tags.map((name) => tags.get(normalised(name)));
    if (wanted.includes(undefined)) {
      return 'tag_limit';
    }
    const tagIds = [...new Set([...options.tagIds, ...wanted.filter((id) => id !== undefined)])];
    const contact = row.email
      ? await this.records.lock(scope, { email: row.email }, session)
      : null;
    if (contact?.restrictedAt) {
      return 'restricted';
    }
    const nextTags = [...new Set([...(contact?.tagIds ?? []), ...tagIds])];
    if (nextTags.length > contactLimits.tags) {
      return 'tag_limit';
    }
    const changed = changesTo(contact?.values ?? {}, row.values, options.existing);
    const values: StoredValues = { ...contact?.values };
    for (const key of changed) {
      values[key] = { value: row.values[key] ?? '', by: 'import', at, importId, userId };
    }
    const by = { at, userId, type: 'imported' as const };
    if (!contact) {
      const identity = { ...(row.email && { email: row.email }), values };
      if (!identifiable(identity)) {
        return 'no_identity';
      }
      const created = await this.records.insert(
        scope,
        {
          ...identity,
          origin: 'import',
          acquisition: 'added',
          importId,
          createdBy: userId,
          createdAt: at,
          workedAt: at,
          tagIds: nextTags,
        },
        session,
      );
      await this.setMarketing(scope, options, created._id, row.email, userId, at, session);
      await this.records.note(scope, { ...by, contactId: created._id }, session);
      await this.records.update(
        scope,
        created,
        { marketing: await this.records.marketing(scope, created, session) },
        session,
      );
      return 'created';
    }
    const before = contact.marketing.status;
    await this.setMarketing(scope, options, contact._id, row.email, userId, at, session);
    const marketing = await this.records.marketing(scope, contact, session);
    const restored = contact.state === 'deleted';
    const unchanged =
      changed.length === 0 &&
      nextTags.length === contact.tagIds.length &&
      marketing.status === before &&
      !restored;
    if (unchanged) {
      return 'unchanged';
    }
    await this.records.note(
      scope,
      { ...by, contactId: contact._id, ...(changed.length > 0 && { changes: changed }) },
      session,
    );
    const updated = await this.records.update(
      scope,
      contact,
      {
        values,
        tagIds: nextTags,
        marketing,
        ...(changed.length > 0 && { revision: contact.revision + 1 }),
        ...(restored && { state: 'active' as const, deletedAt: undefined, purgeAt: undefined }),
        ...this.records.worked(contact, at),
      },
      session,
    );
    if (changed.length > 0) {
      await this.records.refresh(scope, updated, session);
    }
    return 'updated';
  }

  /** An import can unsubscribe people, but never undoes an opt-out. */
  private async setMarketing(
    scope: WorkspaceScope,
    { marketing }: ImportOptions,
    contactId: string,
    email: string | undefined,
    userId: string,
    at: Date,
    session: ClientSession,
  ) {
    if (!marketing || !email) {
      return;
    }
    if (marketing.status === 'unsubscribed') {
      await this.consents.withdraw(scope, email, { at, channel: 'import', userId }, session);
      await this.suppressions.add(scope, email, { at, source: 'import' }, session);
      return;
    }
    const optedOut = await this.suppressions.find(scope, email, session);
    const held = optedOut ? [] : await this.consents.forPerson(scope, email, session);
    // Someone who withdrew before opt-outs were kept apart has a withdrawn record: that counts.
    if (!optedOut && held.length === 0) {
      await this.consents.record(
        scope,
        { email, contactId, source: 'import', note: marketing.note, userId, at },
        session,
      );
    }
  }
}

const sorted = (problems: ReadonlyMap<ImportProblem, number>) =>
  [...problems]
    .map(([problem, rows]) => ({ problem, rows }))
    .sort((one, other) => other.rows - one.rows);

/**
 * The details a row changes on someone who is already a contact. Filling leaves everything that
 * was ever set, including what a member emptied on purpose. An empty cell changes nothing.
 */
const changesTo = (
  current: StoredValues,
  given: Partial<Record<ContactProperty, string>>,
  existing: ImportOptions['existing'],
) =>
  contactPropertyKeys.filter((key) => {
    const value = given[key];
    if (!value) {
      return false;
    }
    const held = current[key];
    return existing === 'fill' ? !held : !held || !sameValue(key, held.value, value);
  });

const readBody = async (request: Request) => {
  const tooLarge = () => invalidFile('A file can be up to 5 MB. Split it and import each part.');
  if (Number(request.get('content-length') ?? 0) > contactLimits.importBytes) {
    request.resume();
    throw tooLarge();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > contactLimits.importBytes) {
      throw tooLarge();
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};
