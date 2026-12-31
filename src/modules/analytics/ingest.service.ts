import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { MongoBulkWriteError } from 'mongodb';
import {
  analyticsBatch,
  analyticsForget,
  analyticsRetentionDefaults,
  type AnalyticsBatch,
} from '@nithly/contracts';
import { countEvent } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { type Config, CONFIG } from '../../config/config.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database, duplicateKey } from '../../database/database.js';
import { tokenHash } from '../../platform/crypto/tokens.js';
import { Logger } from '../../platform/logging/logger.js';
import { WebsiteCatalog } from '../websites/index.js';
import { CollectionGate } from '../privacy/index.js';
import {
  type AnalyticsPageView,
  AnalyticsRepository,
  type RejectionReason,
} from './analytics.repository.js';
import {
  channelOf,
  isAutomated,
  normalisePath,
  normaliseReferrer,
  normaliseTags,
} from './normalise.js';

const dayMs = 86_400_000;
const minuteMs = 60_000;
const hourMs = 60 * minuteMs;

const usageRetentionMs = 35 * dayMs;
/** Security limits per client: batches a minute, deletion requests an hour. */
const batchesPerMinute = 60;
const forgetsPerHour = 10;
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
 * Takes in what the tracking script sends. Every request answers the same way, so a sender
 * learns nothing; what was refused is counted per reason for the website's Analytics panel.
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
    private readonly db: Database,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /**
   * Leaves the rest of a sudden crowd out: visits are then counted short, and responses still get
   * in. It is written in the log once a minute, with how many batches were left out.
   */
  async accept(request: IngestRequest) {
    if (this.running >= atOnce) {
      this.leftOut += 1;
      if (Date.now() - this.leftOutAt >= minuteMs) {
        this.logger.warn({ event: 'analytics_busy', count: this.leftOut });
        this.leftOut = 0;
        this.leftOutAt = Date.now();
      }
      return;
    }
    this.running += 1;
    try {
      await this.take(request);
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

  private async take({
    trackingId,
    origin,
    body,
    client,
    userAgent,
    now = new Date(),
  }: IngestRequest) {
    const target = await this.target(trackingId);
    // Test tracking is retired: its IDs still accept deletion requests, but collect nothing.
    if (target?.environment !== 'production') {
      return;
    }
    // The website's owners switched its analytics off: nothing is stored, the refusal is counted.
    if (!target.settings.enabled) {
      await this.reject(target, 'disabled', now);
      return;
    }
    if (!this.allowedOrigin(target, origin)) {
      await this.reject(target, 'origin', now);
      return;
    }
    const attempts = await countEvent(
      this.rateLimits,
      'analytics-batch:client',
      `${utcDay(now)}:${client ?? 'unknown'}`,
      minuteMs,
    );
    if (attempts === null || attempts > batchesPerMinute) {
      await this.reject(target, 'rate', now);
      return;
    }
    if (isAutomated(userAgent)) {
      await this.reject(target, 'bot', now);
      return;
    }
    const parsed = analyticsBatch.safeParse(readJson(body));
    if (!parsed.success || parsed.data.events.length > this.config.analytics.batchEvents) {
      await this.reject(target, 'invalid', now);
      return;
    }
    const batch = parsed.data;
    const events = batch.events.flatMap((event) => {
      const path = normalisePath(event.path);
      return path ? [{ ...event, path }] : [];
    });
    if (events.length < batch.events.length) {
      await this.reject(target, 'invalid', now, batch.events.length - events.length);
    }
    if (events.length === 0) {
      return;
    }
    if (!(await this.claimQuota(target, events.length, now))) {
      await this.reject(target, 'quota', now, events.length);
      return;
    }
    const retention = await this.retention(target);
    const stored = await this.storeEvents(target, batch, events, now, retention.pageViewMs);
    await this.storeSession(target, batch, stored, now, retention.sessionMs);
    await this.keepDeletionKey(target, batch, new Date(now.getTime() + retention.sessionMs), now);
  }

  /**
   * The visitor's deletion credential lasts exactly as long as their latest visit is kept. A new
   * visit registers it (as a digest; resent harmlessly by every visit); every batch extends it.
   * The credential is only ever looked up by `forget`, never by ingest.
   */
  private async keepDeletionKey(target: Target, batch: AnalyticsBatch, expiresAt: Date, now: Date) {
    const keys = this.analytics.deletionKeys(target.scope);
    if (!batch.deletionKey) {
      await keys.updateMany(
        { environmentId: target.environmentId, visitorId: batch.visitor },
        { $max: { expiresAt } },
      );
      return;
    }
    const write = () =>
      keys.updateOne(
        { _id: tokenHash(batch.deletionKey ?? '') },
        {
          // A key already registered keeps its visitor and environment.
          $setOnInsert: {
            orgId: target.orgId,
            websiteId: target.websiteId,
            environmentId: target.environmentId,
            environment: target.environment,
            visitorId: batch.visitor,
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
      sessionId: batch.session,
      visitorId: batch.visitor,
      eventId: event.id,
      kind: event.kind,
      path: event.path,
      at: now,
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
      pages: kept.filter(({ kind }) => kind === 'page').length,
      firstPath: documents[0]?.path ?? '/',
    };
  }

  private async storeSession(
    target: Target,
    batch: AnalyticsBatch,
    stored: { pages: number; firstPath: string },
    now: Date,
    keepMs: number,
  ) {
    const landingPath = (batch.start && normalisePath(batch.start.landingPath)) ?? stored.firstPath;
    const referrerHost = normaliseReferrer(batch.start?.referrer, target.hostnames);
    const utm = normaliseTags(batch.start?.utm);
    const write = () =>
      this.analytics.sessions(target.scope).updateOne(
        { environmentId: target.environmentId, sessionId: batch.session },
        {
          $setOnInsert: {
            _id: randomUUID(),
            orgId: target.orgId,
            websiteId: target.websiteId,
            environment: target.environment,
            visitorId: batch.visitor,
            startedAt: now,
            converted: false,
            acceptedResponses: 0,
            landingPath,
            channel: channelOf({ utm, referrer: referrerHost }),
            ...(referrerHost && { referrerHost }),
            ...(utm && { utm }),
            ...(batch.start?.device && { device: batch.start.device }),
          },
          $max: {
            lastSeenAt: now,
            expiresAt: new Date(now.getTime() + keepMs),
          },
          $inc: { pageViews: stored.pages },
        },
        { upsert: true },
      );
    try {
      await write();
    } catch (error) {
      // Two first batches of one visit at once: the second becomes an update.
      if (!duplicateKey(error)) {
        throw error;
      }
      await write();
    }
  }

  /**
   * Deletes visits together with what linked responses to them. A response arriving, or being
   * reviewed, at the same moment writes the visit too, so one of the two waits for the other.
   */
  private async deleteVisits(target: Target, filter: { environmentId: string; visitorId: string }) {
    const sessions = this.analytics.sessions(target.scope);
    await this.db.transaction(async (session) => {
      const visits = await sessions.find(filter, { session, projection: { _id: 1 } }).toArray();
      const visitIds = visits.map(({ _id }) => _id);
      await sessions.deleteMany({ _id: { $in: visitIds } }, { session });
      await this.analytics
        .outcomes(target.scope)
        .deleteMany({ visitId: { $in: visitIds } }, { session });
    });
  }

  /**
   * `nithly('forget')`: deletes the past visits and page views of each visitor whose deletion
   * credential is presented, in this environment only, then removes that visitor's credentials so
   * none works twice. Works before or after consent was withdrawn. Responses, conversions (with
   * their attribution snapshots, which hold no reference) and daily counts are untouched.
   * Rate-limited; every request answers the same way.
   */
  async forget({ trackingId, origin, body, client, now = new Date() }: IngestRequest) {
    const target = await this.target(trackingId);
    if (!target || !this.allowedOrigin(target, origin)) {
      return;
    }
    const attempts = await countEvent(
      this.rateLimits,
      'analytics-forget:client',
      `${utcDay(now)}:${client ?? 'unknown'}`,
      hourMs,
    );
    const parsed = analyticsForget.safeParse(readJson(body));
    if (attempts === null || attempts > forgetsPerHour || !parsed.success) {
      return;
    }
    const keys = this.analytics.deletionKeys(target.scope);
    for (const key of new Set(parsed.data.keys)) {
      const found = await keys.findOne(
        { _id: tokenHash(key), environmentId: target.environmentId },
        { projection: { visitorId: 1 } },
      );
      if (!found) {
        continue;
      }
      const filter = { environmentId: target.environmentId, visitorId: found.visitorId };
      await this.analytics.pageViews(target.scope).deleteMany(filter);
      await this.deleteVisits(target, filter);
      // Last, so a failure part-way leaves the credential to try again.
      await keys.deleteMany(filter);
    }
  }
}
