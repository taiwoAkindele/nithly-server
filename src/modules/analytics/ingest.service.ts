import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { MongoBulkWriteError, type UpdateFilter } from 'mongodb';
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
import { duplicateKey } from '../../database/database.js';
import { describeError, Logger } from '../../platform/logging/logger.js';
import { WebsiteCatalog } from '../websites/index.js';
import { CollectionGate } from '../privacy/index.js';
import { AnalyticsHealth } from './analytics-health.js';
import {
  type AnalyticsPageView,
  AnalyticsRepository,
  type AnalyticsUsage,
  type RejectionReason,
} from './analytics.repository.js';
import { ClosedVisits } from './closed-visits.js';
import { AnalyticsLimits } from './limits.js';
import { channelOf, isAutomated, normaliseReferrer, normaliseTags } from './normalise.js';
import { normalisePath, pathRules } from './path-rules.js';
import { VisitDeletions } from './visit-deletions.js';
import { referenceDigest, visitHandle } from './visit-references.js';

const dayMs = 86_400_000;
const minuteMs = 60_000;
const hourMs = 60 * minuteMs;

const usageRetentionMs = 35 * dayMs;
/** The longest a workspace may keep visits. Reports need to know until then what was missed. */
const longestKeptMs = 760 * dayMs;
/**
 * Security limits for each client address. These count messages, whatever number of events each
 * holds; only the daily limit counts events. Many phones on one network can share an address, so
 * there is one limit for each website, and a higher one for all of them together.
 */
const batchesPerMinute = { website: 120, all: 600 };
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
/**
 * Batches this process stores at once, and of one website, so that a busy one leaves room for the
 * others. Forms share the database connections, and come first.
 */
const atOnce = { all: 10, website: 6 };
/** A website that loses this many messages within a minute misses visits worth telling about. */
const lostWorthNoting = 50;
/**
 * How many of them one address can stand for: with fewer than ten addresses it is more likely one
 * sender than a crowd, and reports only say that visits may be missing. Otherwise anybody could
 * make a business's numbers incomplete from one computer.
 */
const lostPerAddress = 5;
/** Refusals in a day that may hide visits: this many, and this share of what was taken in. */
const refusedWorthNoting = 50;
const refusedShare = 0.05;
/** A time of doubt is carried on at most this often, so that a flood doesn't write twice as much. */
const doubtEveryMs = minuteMs;
/** Websites whose losses are counted at a time. */
const lostKept = 1_000;

/** What matters of a day's record as it was. */
const seenBefore = { limitReached: 1, accepted: 1, 'rejected.rate': 1, doubtedTo: 1 };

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
const isTrackingId = (value: string) => /^[0-9a-f-]{36}$/iu.test(value);
/** Visits are missing from one time to the other: kept for as long as visits themselves can be. */
const missing = (from: Date, to: Date) => ({
  $min: { missedFrom: from },
  $max: { missedTo: to, expiresAt: new Date(to.getTime() + longestKeptMs) },
});
/** Visits may be missing, or not. Kept as long, so that reports can go on saying so. */
const doubted = (from: Date, to: Date) => ({
  $min: { doubtedFrom: from },
  $max: { doubtedTo: to, expiresAt: new Date(to.getTime() + longestKeptMs) },
});
/** One sender, roughly: an IPv6 network gives each of its members a great many addresses. */
const senderOf = (client = 'unknown') => client.split(':').slice(0, 4).join(':');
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
  private readonly runningOf = new Map<string, number>();
  private readonly lost = new Map<
    string,
    { since: number; count: number; crowd: number; senders: Map<string, number> }
  >();
  private leftOut = 0;
  private leftOutAt = 0;

  constructor(
    private readonly websites: WebsiteCatalog,
    private readonly analytics: AnalyticsRepository,
    private readonly rateLimits: RateLimitsRepository,
    private readonly limits: AnalyticsLimits,
    private readonly health: AnalyticsHealth,
    private readonly collection: CollectionGate,
    private readonly closed: ClosedVisits,
    private readonly deletions: VisitDeletions,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /**
   * Leaves the rest of a sudden crowd out: visits are then counted short, and responses still get
   * in. It is written in the log once a minute, with how many batches were left out, and reports
   * say so if a website lost many.
   *
   * Returns the website a batch came from if its deletion credential is registered now, so that
   * the script needn't send it again.
   */
  async accept(request: IngestRequest): Promise<string | undefined> {
    const { trackingId } = request;
    if (!isTrackingId(trackingId)) {
      return undefined;
    }
    this.health.count('received');
    const own = this.runningOf.get(trackingId) ?? 0;
    if (this.running >= atOnce.all || own >= atOnce.website) {
      this.leaveOut(request);
      return undefined;
    }
    this.running += 1;
    this.runningOf.set(trackingId, own + 1);
    try {
      return (await this.take(request)) ? request.origin : undefined;
    } catch (error) {
      this.health.count('failed');
      throw error;
    } finally {
      this.running -= 1;
      const left = (this.runningOf.get(trackingId) ?? 1) - 1;
      if (left > 0) {
        this.runningOf.set(trackingId, left);
      } else {
        this.runningOf.delete(trackingId);
      }
    }
  }

  private leaveOut({ trackingId, origin, client }: IngestRequest) {
    const now = Date.now();
    this.health.count('leftOut');
    this.leftOut += 1;
    if (now - this.leftOutAt >= minuteMs) {
      this.logger.warn({ event: 'analytics_busy', count: this.leftOut });
      this.leftOut = 0;
      this.leftOutAt = now;
    }
    let lost = this.lost.get(trackingId);
    if (!lost || now - lost.since >= minuteMs) {
      if (this.lost.size >= lostKept) {
        this.lost.clear();
      }
      lost = { since: now, count: 0, crowd: 0, senders: new Map() };
      this.lost.set(trackingId, lost);
    }
    lost.count += 1;
    // Once for each a minute at most, so that telling about a crowd doesn't add to it.
    const note = (update: typeof missing | typeof doubted, since: number) => {
      this.noteLost(trackingId, origin, update, new Date(since), new Date(now)).catch(
        (error: unknown) => {
          this.logger.warn({ event: 'analytics_loss_not_noted', ...describeError(error) });
        },
      );
    };
    if (lost.crowd < lostWorthNoting) {
      // In memory for a minute, and never more senders than make a crowd.
      const sender = senderOf(client);
      const sent = (lost.senders.get(sender) ?? 0) + 1;
      if (sent <= lostPerAddress) {
        lost.senders.set(sender, sent);
        lost.crowd += 1;
        if (lost.crowd === lostWorthNoting) {
          lost.senders.clear();
          note(missing, lost.since);
        }
      }
    }
    if (lost.count === lostWorthNoting && lost.crowd < lostWorthNoting) {
      note(doubted, lost.since);
    }
  }

  private async noteLost(
    trackingId: string,
    origin: string | undefined,
    update: typeof missing | typeof doubted,
    from: Date,
    to: Date,
  ) {
    const target = await this.target(trackingId);
    if (
      target?.environment === 'production' &&
      !target.archived &&
      target.settings.enabled &&
      this.allowedOrigin(target, origin)
    ) {
      await this.changeUsage(target, to, update(from, to));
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
      },
      expiresAt: new Date(now.getTime() + usageRetentionMs),
    };
  }

  /** Changes the day's record, or begins it. Returns it as it was. */
  private async changeUsage(target: Target, now: Date, update: UpdateFilter<AnalyticsUsage>) {
    const { filter, onInsert, expiresAt } = this.usageKey(target, now);
    const write = () =>
      this.analytics.usage(target.scope).findOneAndUpdate(
        filter,
        {
          ...update,
          // Never earlier than before: see `missing`.
          $max: { expiresAt, ...update.$max },
          $setOnInsert: { ...onInsert, accepted: 0 },
        },
        { upsert: true, returnDocument: 'before', projection: seenBefore },
      );
    try {
      return await write();
    } catch (error) {
      // Begun at the same moment by another request: now it is there.
      if (!duplicateKey(error)) {
        throw error;
      }
      return write();
    }
  }

  /** Counts a message that was refused. */
  private async reject(target: Target, reason: Exclude<RejectionReason, 'quota'>, now: Date) {
    return this.changeUsage(target, now, { $inc: { [`rejected.${reason}`]: 1 } });
  }

  /**
   * Counts a message from an address that sends too fast. Once they are many for what the website
   * gets, real visitors behind one address may be among them, so reports say that visits may be
   * missing. It is no more than that: one computer can bring it about.
   */
  private async tooFast(target: Target, now: Date) {
    const before = await this.reject(target, 'rate', now);
    const refused = (before?.rejected?.rate ?? 0) + 1;
    const enough = Math.max(refusedWorthNoting, (before?.accepted ?? 0) * refusedShare);
    const noted = before?.doubtedTo?.getTime() ?? 0;
    if (refused >= enough && now.getTime() - noted >= doubtEveryMs) {
      await this.changeUsage(target, now, doubted(now, now));
    }
  }

  /** Counts events over the day's limit, and since when visits are missing because of it. */
  private async overLimit(target: Target, count: number, now: Date) {
    const before = await this.changeUsage(target, now, {
      ...missing(now, now),
      $inc: { 'rejected.quota': count },
      $set: { limitReached: true },
    });
    if (!before?.limitReached) {
      this.logger.warn({
        event: 'analytics_limit_reached',
        workspaceId: target.orgId,
        resourceType: 'website',
        resourceId: target.websiteId,
      });
    }
  }

  /**
   * Counts `count` events against today's quota; false once they don't fit. The check and the
   * count are one step in the database, so any number of messages and servers together never store
   * more than the limit.
   */
  private async claimQuota(target: Target, count: number, now: Date) {
    const limit = await this.limits.dailyEvents(target.scope, target.dailyEvents);
    if (count > limit) {
      return false;
    }
    const { filter, onInsert, expiresAt } = this.usageKey(target, now);
    const claim = (upsert: boolean) =>
      this.analytics.usage(target.scope).findOneAndUpdate(
        { ...filter, accepted: { $lte: limit - count } },
        {
          $inc: { accepted: count },
          $max: { lastAcceptedAt: now, expiresAt },
          $setOnInsert: onInsert,
        },
        { upsert, returnDocument: 'after', projection: { _id: 1 } },
      );
    try {
      return (await claim(true)) !== null;
    } catch (error) {
      // The day's record exists: it is full, or another message began it at the same moment.
      if (duplicateKey(error)) {
        return (await claim(false)) !== null;
      }
      throw error;
    }
  }

  private async target(trackingId: string) {
    return isTrackingId(trackingId) ? this.websites.trackingTarget(trackingId) : null;
  }

  /** Whether an address sends more messages a minute than one browser, or network, would. */
  private async tooMany({ environmentId }: Target, client: string | undefined, now: Date) {
    const from = `${utcDay(now)}:${client ?? 'unknown'}`;
    const over = async (action: string, key: string, most: number) => {
      const count = await countEvent(this.rateLimits, action, key, minuteMs);
      return count === null || count > most;
    };
    // One that floods a website doesn't use up what its address may send to the others.
    return (
      (await over(
        'analytics-batch:website-client',
        `${environmentId}:${from}`,
        batchesPerMinute.website,
      )) || (await over('analytics-batch:client', from, batchesPerMinute.all))
    );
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
    if (await this.tooMany(target, client, now)) {
      this.health.count('refused');
      await this.tooFast(target, now);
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
    const rules = pathRules(target.hiddenPaths);
    const events = batch.events.flatMap((event) => {
      const path = normalisePath(event.path, rules);
      return path ? [{ ...event, path }] : [];
    });
    if (events.length < batch.events.length) {
      await this.reject(target, 'invalid', now);
    }
    if (events.length === 0) {
      return false;
    }
    if (!(await this.claimQuota(target, events.length, now))) {
      await this.overLimit(target, events.length, now);
      return false;
    }
    const retention = await this.retention(target);
    await this.keepDeletionKey(target, visit, new Date(now.getTime() + retention.sessionMs), now);
    const stored = await this.storeEvents(target, batch, visit, events, now, retention.pageViewMs);
    const landingPath = normalisePath(batch.start.landingPath, rules) ?? stored.firstPath;
    const created = await this.storeSession(
      target,
      batch,
      visit,
      { ...stored, landingPath },
      now,
      retention.sessionMs,
    );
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
    stored: { pages: number; landingPath: string; lastAt: Date },
    now: Date,
    keepMs: number,
  ) {
    const { start, sent } = batch;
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
            landingPath: stored.landingPath,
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
