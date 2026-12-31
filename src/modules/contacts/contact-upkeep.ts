import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleInit } from '@nestjs/common';
import type { ContactProperty } from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import { type Config, CONFIG } from '../../config/config.js';
import { Database } from '../../database/database.js';
import { crossTenant, systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Erasure } from '../../platform/erasure/erasure.js';
import { Events } from '../../platform/jobs/events.js';
import { GiveUp, type JobContext, JobQueue } from '../../platform/jobs/job-queue.js';
import { JobRunner } from '../../platform/jobs/job-runner.js';
import { describeError, Logger } from '../../platform/logging/logger.js';
import { memberRemoved } from '../organizations/index.js';
import { CollectionGate } from '../privacy/index.js';
import { ConsentRecords, ConversionRecords, ResponseRecords } from '../submissions/index.js';
import { Suppressions } from '../suppressions/index.js';
import { contactHistoryJob } from './contact-engagement.js';
import { ContactImports } from './contact-imports.js';
import { ContactPresenter } from './contact-presenter.js';
import { ContactRecords, responseEntryId } from './contact-records.js';
import { purgeAfter } from './contact-recovery.js';
import { contactSyncJob, ContactSync, syncAttempts } from './contact-sync.js';
import { displayName } from './contact-text.js';
import { propertyLabel } from './contacts.service.js';
import { type Contact, ContactsRepository } from './contacts.repository.js';

export const contactSweepJob = 'contacts.sweep';
export const contactBackfillJob = 'contacts.backfill';
export const unassignJob = 'contacts.unassign';
export const backfillKey = (orgId: string) => `${contactBackfillJob}:${orgId}`;

const hourMs = 3_600_000;
const dayMs = 24 * hourMs;
const batch = 100;
const batchesPerRun = 50;
/** Responses a server from before contacts took in during a deployment are found within this. */
const reconcileFrom = 3 * dayMs;
/** Newer than this, the response's own job is probably still on its way. */
const reconcileSettle = 10 * 60_000;
const retriedPerRun = 500;
const copied = 5_000;

const sweepHour = (at: Date) => new Date(Math.floor(at.getTime() / hourMs) * hourMs);
export const contactSweepKey = (at: Date) => `contacts-sweep:${sweepHour(at).toISOString()}`;

/**
 * What keeps contacts right without anyone asking: erasing them with the person, giving the
 * person their copy, removing what was deleted 30 days ago, applying a workspace's retention
 * period, letting go of owners who left, and finding responses whose contact was never made.
 */
@Injectable()
export class ContactUpkeep implements OnModuleInit, OnApplicationBootstrap {
  constructor(
    private readonly repository: ContactsRepository,
    private readonly records: ContactRecords,
    private readonly sync: ContactSync,
    private readonly presenter: ContactPresenter,
    private readonly responses: ResponseRecords,
    private readonly consents: ConsentRecords,
    private readonly conversions: ConversionRecords,
    private readonly suppressions: Suppressions,
    private readonly gate: CollectionGate,
    private readonly db: Database,
    private readonly audit: AuditService,
    private readonly erasure: Erasure,
    private readonly events: Events,
    private readonly imports: ContactImports,
    private readonly jobs: JobQueue,
    private readonly runner: JobRunner,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    this.registerErasure();
    this.runner.register(contactSweepJob, (_job, context) => this.runSweep(context));
    this.runner.register(contactBackfillJob, async ({ orgId }, { signal, progress }) => {
      if (!orgId) {
        throw new GiveUp('invalid_payload');
      }
      await this.backfill(systemScope(orgId, 'job'), signal, progress);
    });
    this.runner.register(contactHistoryJob, async ({ orgId }, { signal, progress }) => {
      if (!orgId) {
        throw new GiveUp('invalid_payload');
      }
      await this.history(systemScope(orgId, 'job'), signal, progress);
    });
    this.events.subscribe(memberRemoved, { job: unassignJob });
    this.runner.register(unassignJob, async ({ orgId, payload }) => {
      const userId = payload['userId'];
      if (!orgId || typeof userId !== 'string') {
        throw new GiveUp('invalid_payload');
      }
      const scope = systemScope(orgId, 'job');
      await this.repository
        .contacts(scope)
        .updateMany({ ownerId: userId }, { $unset: { ownerId: true }, $inc: { lockSequence: 1 } });
      await this.repository.views(scope).deleteMany({ userId, shared: false });
    });
  }

  async onApplicationBootstrap() {
    if (this.config.jobs.runner) {
      await this.schedule(new Date());
    }
  }

  private registerErasure() {
    this.erasure.register({
      name: 'contacts',
      collections: ['contacts', 'contact_activity', 'contact_notes', 'contact_import_rows'],
      // A contact is kept on its own terms: deleting a response only marks where it was.
      eraseResponses: async (session, scope, ids, { now }) => {
        await this.repository
          .activity(scope)
          .updateMany(
            { _id: { $in: ids.map(responseEntryId) } },
            { $set: { responseDeletedAt: now } },
            { session },
          );
      },
      personRecords: async (session, scope, { email, contactId }) => {
        const contact = email
          ? await this.repository
              .contacts(scope)
              .findOne({ email }, { session, projection: { _id: 1 } })
          : null;
        const contacts = [contactId, contact?._id].filter((id) => id !== undefined);
        return {
          contacts: [...new Set(contacts)],
          importRows: email ? await this.records.stagedIds(scope, email, session) : [],
        };
      },
      eraseRecords: async (session, scope, { contacts, importRows }, { mayBeNewer }) => {
        await this.repository
          .importRows(scope)
          .deleteMany({ _id: { $in: importRows } }, { session });
        for (const contactId of contacts) {
          const contact = await this.records.lock(scope, { _id: contactId }, session);
          if (contact) {
            // The responses they asked to erase are already gone from the timeline.
            const newer = mayBeNewer
              ? await this.records.responseIds(scope, contactId, session)
              : [];
            await this.records.anonymiseConversions(scope, contactId, newer, session);
            await this.records.remove(scope, contact, session);
            // Someone who wrote again while the deletion waited is a new contact, from that response.
            for (const submissionId of newer) {
              await this.jobs.enqueue(session, {
                key: `${contactSyncJob}:${submissionId}:after:${contactId}`,
                type: contactSyncJob,
                orgId: scope.orgId,
                payload: { submissionId },
                maxAttempts: syncAttempts,
              });
            }
          }
        }
      },
    });
    this.erasure.registerPerson({
      find: async (scope, email, session) => {
        const options = session ? { session } : {};
        const contact = await this.repository.contacts(scope).findOne({ email }, options);
        return (
          contact && {
            id: contact._id,
            name: displayName(contact),
            marketing: contact.marketing.status,
            restricted: contact.restrictedAt !== undefined,
            deleted: contact.state === 'deleted',
            notes: await this.repository
              .notes(scope)
              .countDocuments({ contactId: contact._id }, options),
          }
        );
      },
      responses: (scope, contactId, session) => this.records.responseIds(scope, contactId, session),
      copy: (scope, contactId, session) => this.copy(scope, contactId, session),
      consentChanged: async (scope, email, session) => {
        const contact = await this.records.lock(scope, { email }, session);
        if (contact) {
          await this.records.update(
            scope,
            contact,
            { marketing: await this.records.marketing(scope, contact, session) },
            session,
          );
        }
      },
    });
  }

  /** The person's own copy of their contact, in words. Restricted contacts are included. */
  private async copy(scope: WorkspaceScope, contactId: string, session: ClientSession) {
    const contact = await this.repository.contacts(scope).findOne({ _id: contactId }, { session });
    if (!contact) {
      return null;
    }
    const about = { contactId };
    const notes = await this.repository
      .notes(scope)
      .find(about, { session, sort: { createdAt: -1 }, limit: copied })
      .toArray();
    const entries = await this.repository
      .activity(scope)
      .find(about, { session, sort: { at: -1, _id: -1 }, limit: copied })
      .toArray();
    const consents = contact.email
      ? await this.consents.forPerson(scope, contact.email, session)
      : [];
    const optOut = contact.email
      ? await this.suppressions.find(scope, contact.email, session)
      : null;
    const [row] = await this.presenter.rows(scope, [contact]);
    const said = { response: 'a form response', member: 'a team member', import: 'an import' };
    return {
      email: contact.email ?? null,
      details: Object.entries(contact.values)
        .filter(([, item]) => item.value)
        .map(([key, item]) => ({
          detail: propertyLabel(key as ContactProperty),
          value: item.value,
          from: said[item.by],
          at: item.at.toISOString(),
        })),
      status: contact.status,
      tags: row?.tags.map(({ name }) => name) ?? [],
      createdAt: contact.createdAt.toISOString(),
      originalSource: row?.originalSource ?? null,
      latestSource: row?.latestSource ?? null,
      marketing: {
        status: contact.marketing.status,
        unsubscribedAt: optOut?.at.toISOString() ?? null,
        records: consents.map((record) => ({
          status: record.status,
          wording: record.wording ?? null,
          note: record.note ?? null,
          at: record.createdAt.toISOString(),
        })),
      },
      notes: notes.map(({ text, createdAt }) => ({ text, at: createdAt.toISOString() })),
      timeline: entries.map(({ type, at }) => ({ what: type, at: at.toISOString() })),
    };
  }

  /** Queues the sweep for the hour that `at` falls in. */
  schedule(at: Date) {
    return this.jobs.enqueue(undefined, {
      key: contactSweepKey(at),
      type: contactSweepJob,
      payload: {},
      runAt: at,
      maxAttempts: 3,
    });
  }

  private async runSweep({ signal, progress }: JobContext) {
    const now = new Date();
    // The next hour is queued first, so one failed run doesn't end the schedule.
    await this.schedule(new Date(sweepHour(now).getTime() + hourMs));
    const purged = await this.purge(now, { signal, progress });
    const expired = await this.expire(now, { signal, progress });
    const retried = await this.jobs.retryFailed(contactSyncJob, retriedPerRun);
    const found = await this.reconcile(now);
    const released = await this.imports.releaseStuck(now);
    // One line each, so support can count them: the log keeps a fixed set of fields.
    for (const [outcome, count] of Object.entries({ purged, expired, retried, found, released })) {
      if (count > 0) {
        this.logger.info({ event: 'contacts_sweep', outcome, count });
      }
    }
  }

  private async inBatches(
    signal: AbortSignal | undefined,
    take: () => Promise<Pick<Contact, '_id' | 'orgId'>[]>,
    apply: (scope: WorkspaceScope, contact: Contact, session: ClientSession) => Promise<boolean>,
    progress?: JobContext['progress'],
  ) {
    let done = 0;
    for (let run = 0; run < batchesPerRun && !signal?.aborted; run += 1) {
      const found = await take();
      let changed = 0;
      for (const { _id, orgId } of found) {
        const scope = systemScope(orgId, 'job');
        changed += await this.db.transaction(async (session) => {
          const contact = await this.records.lock(scope, { _id }, session);
          return contact && (await apply(scope, contact, session)) ? 1 : 0;
        });
      }
      done += changed;
      progress?.(done);
      if (found.length < batch || changed === 0) {
        break;
      }
    }
    return done;
  }

  /** Removes contacts deleted more than 30 days ago. Tests pass a workspace. */
  purge(now: Date, { orgId, signal, progress }: { orgId?: string } & Partial<JobContext> = {}) {
    return this.inBatches(
      signal,
      () =>
        this.repository
          .contacts(crossTenant('retention_sweep'))
          .find(
            { purgeAt: { $lte: now }, ...(orgId && { orgId }) },
            { projection: { orgId: 1 }, sort: { purgeAt: 1 }, limit: batch },
          )
          .toArray(),
      async (scope, contact, session) => {
        // Restored since it was read.
        if (contact.state !== 'deleted' || !contact.purgeAt || contact.purgeAt > now) {
          return false;
        }
        await this.records.remove(scope, contact, session);
        return true;
      },
      progress,
    );
  }

  /**
   * Moves contacts without activity for a workspace's chosen period to Recently deleted, where
   * they can still be restored. Restricted contacts are held. Without a period, nothing expires.
   */
  async expire(
    now: Date,
    { orgId, signal, progress }: { orgId?: string } & Partial<JobContext> = {},
  ) {
    let total = 0;
    for (const setting of await this.gate.contactRetention()) {
      if (orgId && setting.orgId !== orgId) {
        continue;
      }
      const before = new Date(now.getTime() - setting.days * dayMs);
      const scope = systemScope(setting.orgId, 'job');
      const expired = await this.inBatches(
        signal,
        () =>
          this.repository
            .contacts(scope)
            .find(
              {
                state: 'active',
                lastActivityAt: { $lt: before },
                restrictedAt: { $exists: false },
              },
              { projection: { orgId: 1 }, sort: { lastActivityAt: 1 }, limit: batch },
            )
            .toArray(),
        async (own, contact, session) => {
          if (
            contact.state !== 'active' ||
            contact.restrictedAt ||
            contact.lastActivityAt >= before
          ) {
            return false;
          }
          await this.records.note(
            own,
            { contactId: contact._id, type: 'deleted', at: now },
            session,
          );
          await this.records.update(
            own,
            contact,
            {
              state: 'deleted',
              deletedAt: now,
              purgeAt: purgeAfter(now),
            },
            session,
          );
          return true;
        },
        progress,
      );
      if (expired > 0) {
        await this.db.transaction((session) =>
          this.audit.record(session, {
            scope: 'workspace',
            orgId: setting.orgId,
            actorUserId: 'retention',
            action: 'contacts.expired',
            resource: { type: 'workspace', id: setting.orgId },
            requestId: contactSweepKey(now),
            details: { contacts: expired },
          }),
        );
      }
      total += expired;
    }
    return total;
  }

  /**
   * Queues the sync of recent responses that never had one: those taken in by a server from
   * before contacts, still running during a deployment. Tests pass a workspace.
   */
  async reconcile(now: Date, { orgId: only }: { orgId?: string } = {}) {
    const missed = await this.responses.missedContacts(
      crossTenant('contacts_reconcile'),
      new Date(now.getTime() - reconcileFrom),
      new Date(now.getTime() - reconcileSettle),
      only,
    );
    let queued = 0;
    // Every one, not the oldest few: some may never succeed, and mustn't hide those after them.
    for await (const { _id, orgId } of missed) {
      const { created } = await this.jobs.enqueue(undefined, {
        key: `${contactSyncJob}:${_id}:reconcile`,
        type: contactSyncJob,
        orgId,
        payload: { submissionId: _id },
        maxAttempts: syncAttempts,
      });
      queued += created ? 1 : 0;
    }
    return queued;
  }

  /**
   * Tells the responses of a workspace's earlier contacts apart: which made the contact, and
   * which came from someone known. Where an even earlier response is gone, and nobody can say
   * whose it was, a contact that seems new after it is `unknown`, not guessed. It remembers
   * nothing: what is done no longer matches, so it can stop anywhere and run again.
   */
  async history(scope: WorkspaceScope, signal?: AbortSignal, progress?: JobContext['progress']) {
    const now = new Date();
    const filter = { acquisition: { $exists: false } };
    const total = await this.repository.contacts(scope).countDocuments(filter);
    const lost = await this.records.earliestLost(scope, now);
    let done = 0;
    const left = this.repository
      .contacts(scope)
      .find(filter, { projection: { _id: 1 }, sort: { _id: 1 }, batchSize: batch });
    for await (const { _id } of left) {
      if (signal?.aborted) {
        break;
      }
      await this.db.transaction(async (session) => {
        const contact = await this.records.lock(scope, { _id }, session);
        if (!contact || contact.acquisition) {
          return;
        }
        const acquisition =
          contact.origin !== 'form'
            ? 'added'
            : lost && lost < contact.createdAt
              ? 'unknown'
              : 'new';
        const next = await this.records.update(scope, contact, { acquisition }, session);
        await this.records.markResponses(scope, next, session);
      });
      done += 1;
      progress?.(done, Math.max(done, total));
    }
    if (signal?.aborted) {
      throw new Error('Contacts are left to go through.');
    }
    // Last, so a run that stopped halfway still finds them.
    for await (const rows of this.conversions.withoutResponse(scope, now)) {
      const unmarked = rows.filter(({ contact }) => !contact);
      progress?.(done, Math.max(done, total));
      const known = await this.records.entriesOf(scope, unmarked);
      await this.db.transaction((session) =>
        this.conversions.mark(
          scope,
          unmarked.flatMap(({ submissionId }) => (known.has(submissionId) ? [] : [submissionId])),
          'unknown',
          session,
        ),
      );
    }
    this.logger.info({ event: 'contact_history', outcome: 'done', count: done });
    return done;
  }

  /**
   * Makes contacts from the responses a workspace already had, and opt-outs from the consent
   * already withdrawn. It remembers nothing: what is done no longer matches, so it can stop
   * anywhere and run again. A response that fails is left for the next run.
   */
  async backfill(scope: WorkspaceScope, signal?: AbortSignal, progress?: JobContext['progress']) {
    // Opt-outs first, so no contact is briefly shown as subscribed.
    let after: string | undefined;
    do {
      const withdrawn = await this.consents.withdrawnPeople(scope, after, batch);
      for (const { email, at } of withdrawn) {
        await this.db.transaction((session) =>
          this.suppressions.add(scope, email, { at, source: 'request' }, session),
        );
      }
      progress?.(0);
      after = withdrawn.length === batch ? withdrawn.at(-1)?.email : undefined;
    } while (after && !signal?.aborted);

    const failed: string[] = [];
    let done = 0;
    let from = '';
    while (!signal?.aborted && failed.length < batch) {
      const found = await this.responses.withoutContact(scope, from, failed, batch);
      if (found.length === 0) {
        break;
      }
      for (const { _id } of found) {
        if (signal?.aborted) {
          break;
        }
        try {
          await this.sync.sync(scope, _id);
          done += 1;
          progress?.(done);
        } catch (error) {
          failed.push(_id);
          this.logger.warn({ event: 'contact_backfill_failed', ...describeError(error) });
        }
      }
      from = found.at(-1)?.email ?? from;
    }
    this.logger.info({ event: 'contact_backfill', outcome: 'done', count: done });
    if (signal?.aborted || failed.length > 0) {
      throw new Error('The backfill has responses left.');
    }
    return done;
  }
}
