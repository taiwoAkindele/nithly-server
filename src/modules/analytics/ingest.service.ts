import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { MongoBulkWriteError } from 'mongodb';
import {
  analyticsBatch,
  analyticsForget,
  analyticsRetentionDefaults,
  analyticsWithdrawal,
  type AnalyticsBatch,
} from '@nithly/contracts';
import { countEvent } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { type Config, CONFIG } from '../../config/config.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { duplicateKey } from '../../database/database.js';
import { describeError, Logger } from '../../platform/logging/logger.js';
import { WebsiteCatalog } from '../websites/index.js';
import { CollectionGate } from '../privacy/index.js';
import {
  type AnalyticsPageView,
  AnalyticsRepository,
  type RejectionReason,
} from './analytics.repository.js';
import { ClosedVisits } from './closed-visits.js';
import {
  channelOf,
  isAutomated,
  normalisePath,
  normaliseReferrer,
  normaliseTags,
} from './normalise.js';
import { VisitDeletions } from './visit-deletions.js';
import { referenceDigest, visitHandle } from './visit-references.js';

const dayMs = 86_400_000;
const minuteMs = 60_000;
const hourMs = 60 * minuteMs;

const usageRetentionMs = 35 * dayMs;
/** Security limits per client: batches a minute, and for each website the other two. */
const batchesPerMinute = 60;
const withdrawalsPerMinute = 60;
const forgetsPerHour = 30;
/** A message that says it is about longer ago than this is wrong about the time. */
const longestAgoMs = dayMs;
/**
 * A message that was held back for longer isn't taken, nor one from a device whose date is that far
 * out. A device may be wrong by this much and a message late by as much again, so the most a message
 * that is taken can be late is twice this: less than what was withdrawn or deleted is remembered for
 * (`closedForMs`). So no message can bring back a visit after that has expired.
 */
export const longestHeldMs = 20 * hourMs;
/** Batches this process stores at once. Forms share its database connections, and come first. */
const atOnce = 10;

type Target = NonNullable<Awaited<ReturnType<WebsiteCatalog['trackingTarget']>>>;
export type IngestRequest = {
  trackingId: string;
  origin: string | undefined;
  body: unknown;
  client: string | undefined;
  userAgent: string | undefined;
  now?: Date;
};

/**
 * What a withdrawal or a deletion comes to. `origin` is the website it came from, which may read
 * the answer; missing when it isn't one of the website's own, and then nothing was done.
 * `later`: nothing is confirmed, and it must be sent again.
 */
export type VisitorAnswer = { origin?: string; state: 'confirmed' | 'invalid' | 'busy' | 'later' };

/** One batch, by the digests that are all the server ever keeps of its references. */
type Visit = { visitorId: string; sessionId: string; key: string };
const marksOf = ({ visitorId, sessionId, key }: Visit) => [visitorId, sessionId, key];

const utcDay = (now: Date) => now.toISOString().slice(0, 10);
const localHost = (hostname: string) =>
  hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1';

/** The JSON a script sent as plain text (so the browser sends no preflight), or nothing. */
const readJson = (body: unknown) => {
  if (typeof body !== 'string') {
    return undefined;
  }
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
};

/**
 * Takes in what the tracking script sends. Every batch of events is answered the same way, except
 * that the website may see that a deletion credential was registered; what was refused is counted
 * per reason for the website's Analytics panel.
 * A withdrawal or deletion is confirmed to the website it came from, or the script sends it again.
 * Form submissions never pass through here: a failure or a full quota can't affect them.
 */
@Injectable()
export class AnalyticsIngest {
  private running = 0;
  private leftOut = 0;
  private leftOutAt = 0;

  constructor(
    private readonly websites: WebsiteCatalog,
    private readonly analytics: AnalyticsRepository,
    private readonly rateLimits: RateLimitsRepository,
    private readonly workspaces: WorkspacesRepository,
    private readonly collection: CollectionGate,
    private readonly closed: ClosedVisits,
    private readonly deletions: VisitDeletions,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /**
   * Leaves the rest of a sudden crowd out: visits are then counted short, and responses still get
   * in. It is written in the log once a minute, with how many batches were left out.
   *
   * Returns the website a batch came from if its deletion credential is registered now, so that
   * the script needn't send it again.
   */
  async accept(request: IngestRequest): Promise<string | undefined> {
    if (this.running >= atOnce) {
      this.leftOut += 1;
      if (Date.now() - this.leftOutAt >= minuteMs) {
        this.logger.warn({ event: 'analytics_busy', count: this.leftOut });
        this.leftOut = 0;
        this.leftOutAt = Date.now();
      }
      return undefined;
    }
    this.running += 1;
    try {
      return (await this.take(request)) ? request.origin : undefined;
    } finally {
      this.running -= 1;
    }
  }

  /** How long the workspace keeps page views and visits: its own choice, or the defaults. */
  private async retention(target: Target) {
    const settings = await this.collection.settings(target.scope);
    const { pageViewDays, sessionDays } = {
      ...analyticsRetentionDefaults,
      ...settings?.analyticsRetention,
    };
    return { pageViewMs: pageViewDays * dayMs, sessionMs: sessionDays * dayMs };
  }

  /**
   * Takes the website's verified host names only. A retired test tracking ID, which can still
   * delete what it collected, also takes this machine's own addresses. On a local instance a verified host may use plain HTTP and a port.
   */
  allowedOrigin(target: Pick<Target, 'environment' | 'hostnames'>, origin: string | undefined) {
    if (!origin) {
      return false;
    }
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      return false;
    }
    if (url.origin !== origin) {
      return false;
    }
    const { hostname, protocol, port } = url;
    if (target.environment === 'development' && localHost(hostname)) {
      return protocol === 'http:' || protocol === 'https:';
    }
    if (!target.hostnames.includes(hostname)) {
      return false;
    }
    if (this.config.surfaces.localInstance) {
      return protocol === 'https:' || protocol === 'http:';
    }
    return protocol === 'https:' && port === '';
  }

  /** The events an environment may store per UTC day: the workspace's own limit, or the default. */
  async dailyLimit(target: Pick<Target, 'scope' | 'orgId'>) {
    const workspace = await this.workspaces
      .organizations(target.scope)
      .findOne({ _id: target.orgId }, { projection: { analyticsDailyEvents: 1 } });
    return workspace?.analyticsDailyEvents ?? this.config.analytics.dailyEvents;
  }

  private usageKey(target: Target, now: Date) {
    const day = utcDay(now);
    return {
      filter: { _id: `${target.environmentId}:${day}` },
      onInsert: {
        orgId: target.orgId,
        websiteId: target.websiteId,
        environmentId: target.environmentId,
        environment: target.environment,
        day,
        expiresAt: new Date(now.getTime() + usageRetentionMs),
      },
    };
  }

  private async reject(target: Target, reason: RejectionReason, now: Date, count = 1) {
    const { filter, onInsert } = this.usageKey(target, now);
    await this.analytics
      .usage(target.scope)
      .updateOne(
        filter,
        { $inc: { [`rejected.${reason}`]: count }, $setOnInsert: { ...onInsert, accepted: 0 } },
        { upsert: true },
      )
      .catch(async (error: unknown) => {
        // Created at the same moment by another request: count on the one that won.
        if (!duplicateKey(error)) {
          throw error;
        }
        await this.analytics
          .usage(target.scope)
          .updateOne(filter, { $inc: { [`rejected.${reason}`]: count } });
      });
  }

  /** Counts `count` events against today's quota; false once they don't fit. */
  private async claimQuota(target: Target, count: number, now: Date) {
    const limit = await this.dailyLimit(target);
    if (count > limit) {
      return false;
    }
    const { filter, onInsert } = this.usageKey(target, now);
    try {
      const claimed = await this.analytics
        .usage(target.scope)
        .findOneAndUpdate(
          { ...filter, accepted: { $lte: limit - count } },
          { $inc: { accepted: count }, $max: { lastAcceptedAt: now }, $setOnInsert: onInsert },
          { upsert: true, returnDocument: 'after', projection: { _id: 1 } },
        );
      return claimed !== null;
    } catch (error) {
      // The day's counter exists and is full: the upsert's insert collided with it.
      if (duplicateKey(error)) {
        return false;
      }
      throw error;
    }
  }

  private async target(trackingId: string) {
    return /^[0-9a-f-]{36}$/iu.test(trackingId) ? this.websites.trackingTarget(trackingId) : null;
  }

  /** Stores one batch. Says whether it registered the visitor's deletion credential. */
  private async take({
    trackingId,
    origin,
    body,
    client,
    userAgent,
    now = new Date(),
  }: IngestRequest): Promise<boolean> {
    const target = await this.target(trackingId);
    // Test tracking is retired: its IDs still accept deletion requests, but collect nothing.
    if (target?.environment !== 'production' || target.archived) {
      return false;
    }
    // The website's owners switched its analytics off: nothing is stored, the refusal is counted.
    if (!target.settings.enabled) {
      await this.reject(target, 'disabled', now);
      return false;
    }
    if (!this.allowedOrigin(target, origin)) {
      await this.reject(target, 'origin', now);
      return false;
    }
    const attempts = await countEvent(
      this.rateLimits,
      'analytics-batch:client',
      `${utcDay(now)}:${client ?? 'unknown'}`,
      minuteMs,
    );
    if (attempts === null || attempts > batchesPerMinute) {
      await this.reject(target, 'rate', now);
      return false;
    }
    if (isAutomated(userAgent)) {
      await this.reject(target, 'bot', now);
      return false;
    }
    const read = readJson(body);
    if (typeof read === 'object' && read !== null && 'v' in read && read.v === 1) {
      // A script from before, which a browser keeps for a day. Its visits followed other rules.
      return false;
    }
    const parsed = analyticsBatch.safeParse(read);
    if (!parsed.success || parsed.data.events.length > this.config.analytics.batchEvents) {
      await this.reject(target, 'invalid', now);
      return false;
    }
    const batch = parsed.data;
    if (Math.abs(now.getTime() - batch.at) > longestHeldMs) {
      await this.reject(target, 'invalid', now);
      return false;
    }
    const { scope, environmentId } = target;
    const visitorId = referenceDigest(batch.visitor);
    const key = batch.deletionKey
      ? referenceDigest(batch.deletionKey)
      : await this.registeredKey(target, visitorId);
    if (!key) {
      // Nobody could ever have these visits deleted, so they aren't kept.
      return false;
    }
    const visit: Visit = { visitorId, sessionId: referenceDigest(batch.session), key };
    // It was on its way when the visitor withdrew, or had their visits deleted.
    if (
      (await this.closed.among(scope, environmentId, marksOf(visit))).size > 0 ||
      (await this.withdrawn(target, visit))
    ) {
      return false;
    }
    const events = batch.events.flatMap((event) => {
      const path = normalisePath(event.path);
      return path ? [{ ...event, path }] : [];
    });
    if (events.length < batch.events.length) {
      await this.reject(target, 'invalid', now, batch.events.length - events.length);
    }
    if (events.length === 0) {
      return false;
    }
    if (!(await this.claimQuota(target, events.length, now))) {
      await this.reject(target, 'quota', now, events.length);
      return false;
    }
    const retention = await this.retention(target);
    await this.keepDeletionKey(target, visit, new Date(now.getTime() + retention.sessionMs), now);
    const stored = await this.storeEvents(target, batch, visit, events, now, retention.pageViewMs);
    const created = await this.storeSession(target, batch, visit, stored, now, retention.sessionMs);
    // Whoever closes a visit writes that down first, and then looks for what is stored. So one that
    // was closed since the look above is seen here, or it has already seen all of this.
    const closed = await this.closed.among(scope, environmentId, marksOf(visit));
    if (closed.size > 0) {
      await this.takeBack(target, visit, { ids: stored.ids, pages: stored.pages, created, closed });
      return false;
    }
    return batch.deletionKey !== undefined;
  }

  /** The digest of the visitor's deletion credential, unless they have asked for deletion. */
  private async registeredKey(target: Target, visitorId: string) {
    const found = await this.analytics.deletionKeys(target.scope).findOne(
      {
        environmentId: target.environmentId,
        visitorId,
        requestedAt: { $exists: false },
      },
      { projection: { _id: 1 } },
    );
    return found?._id;
  }

  /** A visit says itself that it was withdrawn, for as long as it is kept. */
  private async withdrawn({ scope, environmentId }: Target, { sessionId }: Visit) {
    const found = await this.analytics
      .sessions(scope)
      .findOne(
        { environmentId, sessionId, withdrawnAt: { $exists: true } },
        { projection: { _id: 1 } },
      );
    return found !== null;
  }

  /** Removes what one batch stored while its visit was being closed. */
  private async takeBack(
    target: Target,
    { visitorId, sessionId, key }: Visit,
    {
      ids,
      pages,
      created,
      closed,
    }: { ids: string[]; pages: number; created: boolean; closed: ReadonlySet<string> },
  ) {
    const { scope, environmentId } = target;
    const own = { environmentId, sessionId };
    const sessions = this.analytics.sessions(scope);
    await this.analytics.pageViews(scope).deleteMany({ _id: { $in: ids } });
    await sessions.updateOne(own, {
      $set: { withdrawnAt: new Date() },
      $inc: { pageViews: -pages, outcomeRevision: 1 },
    });
    if (closed.has(visitorId) || closed.has(key)) {
      // Deleted, and this came too late to be part of it.
      await sessions.deleteOne({ ...own, acceptedResponses: 0 });
      await this.analytics.deletionKeys(scope).deleteMany({ _id: key, requestedAt: null as never });
    } else if (created) {
      await sessions.deleteOne({ ...own, pageViews: { $lte: 0 }, acceptedResponses: 0 });
    }
  }

  /**
   * The visitor's deletion credential lasts exactly as long as their latest visit is kept: every
   * batch extends it. It is kept before anything else, and only as a digest.
   */
  private async keepDeletionKey(target: Target, visit: Visit, expiresAt: Date, now: Date) {
    const keys = this.analytics.deletionKeys(target.scope);
    const write = () =>
      keys.updateOne(
        { _id: visit.key },
        {
          // A key already registered keeps its visitor and environment.
          $setOnInsert: {
            orgId: target.orgId,
            websiteId: target.websiteId,
            environmentId: target.environmentId,
            environment: target.environment,
            visitorId: visit.visitorId,
            createdAt: now,
          },
          $max: { expiresAt },
        },
        { upsert: true },
      );
    try {
      await write();
    } catch (error) {
      if (!duplicateKey(error)) {
        throw error;
      }
      // Two first batches at once: the second becomes an update. A key held by another
      // workspace is left alone.
      await write().catch((again: unknown) => {
        if (!duplicateKey(again)) {
          throw again;
        }
      });
    }
  }

  private async storeEvents(
    target: Target,
    batch: AnalyticsBatch,
    visit: Visit,
    events: (AnalyticsBatch['events'][number] & { path: string })[],
    now: Date,
    keepMs: number,
  ) {
    const expiresAt = new Date(now.getTime() + keepMs);
    const documents: AnalyticsPageView[] = events.map((event) => ({
      _id: randomUUID(),
      orgId: target.orgId,
      websiteId: target.websiteId,
      environmentId: target.environmentId,
      environment: target.environment,
      sessionId: visit.sessionId,
      visitorId: visit.visitorId,
      eventId: event.id,
      kind: event.kind,
      path: event.path,
      n: event.n,
      ...this.timeOf(batch, event.t, now),
      expiresAt,
    }));
    let refused = new Set<number>();
    try {
      await this.analytics.pageViews(target.scope).insertMany(documents, { ordered: false });
    } catch (error) {
      // A resent batch: the events already stored are skipped, the rest are kept.
      if (!(error instanceof MongoBulkWriteError)) {
        throw error;
      }
      const failures = [error.writeErrors].flat();
      if (failures.some(({ code }) => code !== 11000)) {
        throw error;
      }
      refused = new Set(failures.map(({ index }) => index));
    }
    const kept = documents.filter((_, index) => !refused.has(index));
    if (refused.size > 0) {
      await this.analytics
        .usage(target.scope)
        .updateOne(this.usageKey(target, now).filter, { $inc: { accepted: -refused.size } });
    }
    return {
      ids: kept.map(({ _id }) => _id),
      pages: kept.length,
      firstPath: documents[0]?.path ?? '/',
      lastAt: new Date(Math.max(...documents.map(({ at }) => at.getTime()))),
    };
  }

  /**
   * When something happened, `t` after its visit began: as long ago as it was when the message
   * left. How long that took on the way doesn't matter much, and the device's own date not at all.
   * An impossible time isn't guessed at: it is when the message arrived, and is marked.
   */
  private timeOf({ sent, unsure }: Pick<AnalyticsBatch, 'sent' | 'unsure'>, t: number, now: Date) {
    const ago = sent - t;
    const possible = ago >= 0 && ago <= longestAgoMs;
    return {
      at: possible ? new Date(now.getTime() - ago) : now,
      ...((unsure ?? !possible) && { unsure: true as const }),
    };
  }

  private async storeSession(
    target: Target,
    batch: AnalyticsBatch,
    visit: Visit,
    stored: { pages: number; firstPath: string; lastAt: Date },
    now: Date,
    keepMs: number,
  ) {
    const { start, sent } = batch;
    const landingPath = normalisePath(start.landingPath) ?? stored.firstPath;
    const referrerHost = normaliseReferrer(start.referrer, target.hostnames);
    const utm = normaliseTags(start.utm);
    const began = this.timeOf(batch, 0, now);
    // Forms say when they were sent by this. The message that was quickest to arrive is nearest.
    const beganAt = new Date(now.getTime() - sent);
    const write = () =>
      this.analytics.sessions(target.scope).updateOne(
        { environmentId: target.environmentId, sessionId: visit.sessionId },
        {
          $setOnInsert: {
            _id: randomUUID(),
            orgId: target.orgId,
            websiteId: target.websiteId,
            environment: target.environment,
            visitorId: visit.visitorId,
            handle: visitHandle(batch.session),
            startedAt: began.at,
            ...(batch.unsure && { beganAt }),
            ...(began.unsure && { unsure: true as const }),
            converted: false,
            acceptedResponses: 0,
            landingPath,
            channel: channelOf({ utm, referrer: referrerHost }),
            ...(referrerHost && { referrerHost }),
            ...(utm && { utm }),
            ...(start.device && { device: start.device }),
          },
          ...(!batch.unsure && { $min: { beganAt } }),
          $max: {
            lastSeenAt: stored.lastAt,
            expiresAt: new Date(now.getTime() + keepMs),
          },
          $inc: { pageViews: stored.pages },
        },
        { upsert: true },
      );
    try {
      return (await write()).upsertedCount > 0;
    } catch (error) {
      // Two first batches of one visit at once: the second becomes an update.
      if (!duplicateKey(error)) {
        throw error;
      }
      return (await write()).upsertedCount > 0;
    }
  }

  /**
   * The website a withdrawal or deletion is for, if it comes from there and not too often. Neither
   * ends with the website: it may be archived, or have given up the domain since. What may be done
   * is decided by the random references that the visitor's browser holds, not by the origin.
   */
  private async visitorRequest(
    action: string,
    { trackingId, origin, client, now = new Date() }: IngestRequest,
    { most, everyMs }: { most: number; everyMs: number },
  ) {
    const target = await this.target(trackingId);
    if (!target || !origin) {
      return null;
    }
    const { scope, websiteId, environment } = target;
    if (
      !this.allowedOrigin(target, origin) &&
      !this.allowedOrigin(
        { environment, hostnames: await this.websites.everVerifiedHostnames(scope, websiteId) },
        origin,
      )
    ) {
      return null;
    }
    const attempts = await countEvent(
      this.rateLimits,
      action,
      `${target.environmentId}:${utcDay(now)}:${client ?? 'unknown'}`,
      everyMs,
    );
    return { target, origin, busy: attempts === null || attempts > most, now };
  }

  /**
   * The visitor withdrew their consent: the visits named end at once, and what is on its way for
   * them is refused. What was measured before stays, as withdrawal isn't deletion. Neither the
   * quota nor analytics being switched off stands in its way, and repeating it changes nothing.
   */
  async withdraw(request: IngestRequest): Promise<VisitorAnswer> {
    const limit = { most: withdrawalsPerMinute, everyMs: minuteMs };
    const allowed = await this.visitorRequest('analytics-withdraw:client', request, limit);
    if (!allowed) {
      return { state: 'confirmed' };
    }
    const { target, origin, busy, now } = allowed;
    if (busy) {
      return { origin, state: 'busy' };
    }
    const parsed = analyticsWithdrawal.safeParse(readJson(request.body));
    if (!parsed.success) {
      return { origin, state: 'invalid' };
    }
    const sessionIds = parsed.data.sessions.map(referenceDigest);
    await this.closed.close(target.scope, target, sessionIds, now);
    // A response being stored with one of them either came first, or finds this and has no source.
    await this.analytics.sessions(target.scope).updateMany(
      {
        environmentId: target.environmentId,
        sessionId: { $in: sessionIds },
        withdrawnAt: { $exists: false },
      },
      { $set: { withdrawnAt: now }, $inc: { outcomeRevision: 1 } },
    );
    return { origin, state: 'confirmed' };
  }

  /**
   * `nithly('forget')`: deletes the past visits and page views of each visitor whose deletion
   * credential is presented, in this environment only, before or after consent was withdrawn, and
   * also while analytics is switched off. A used, invented or foreign credential deletes nothing
   * and gets the same answer. See visit-deletions.ts.
   */
  async forget(request: IngestRequest): Promise<VisitorAnswer> {
    const limit = { most: forgetsPerHour, everyMs: hourMs };
    const allowed = await this.visitorRequest('analytics-forget:client', request, limit);
    if (!allowed) {
      return { state: 'confirmed' };
    }
    const { target, origin, busy, now } = allowed;
    if (busy) {
      return { origin, state: 'busy' };
    }
    const parsed = analyticsForget.safeParse(readJson(request.body));
    if (!parsed.success) {
      return { origin, state: 'invalid' };
    }
    let failed = false;
    for (const key of new Set(parsed.data.keys)) {
      // Each is marked even if the one before couldn't be finished, so that none is forgotten.
      await this.deletions
        .request(target.scope, target, referenceDigest(key), now)
        .catch((error: unknown) => {
          failed = true;
          this.logger.warn({ event: 'visit_deletion_failed', ...describeError(error) });
        });
    }
    return { origin, state: failed ? 'later' : 'confirmed' };
  }
}
