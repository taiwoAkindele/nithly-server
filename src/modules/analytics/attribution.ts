import { Inject, Injectable } from '@nestjs/common';
import {
  arrivalContext,
  analyticsReference,
  type AnalyticsChannel,
  type ArrivalContext,
} from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import { type Config, CONFIG } from '../../config/config.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { describeError, Logger } from '../../platform/logging/logger.js';
import { WebsiteCatalog, websiteAnalyticsOf } from '../websites/index.js';
import { type AnalyticsSession, AnalyticsRepository, type Tags } from './analytics.repository.js';
import { channelOf, normalisePath, normaliseReferrer, normaliseTags } from './normalise.js';

/** How long after a visit's last activity a submission may still be linked to it. */
const sessionWindowMs = 24 * 60 * 60_000;
/** Attribution waits at most this long; intake then carries on without it. */
const resolveTimeoutMs = 250;

/**
 * Where one conversion came from, under one model. Nothing here identifies a person or a
 * browser: no visitor or session reference is ever kept on a submission or a conversion.
 */
export type Touch = {
  channel: AnalyticsChannel;
  utm?: Tags;
  landingPath?: string;
  referrerHost?: string;
  /** Seen by Nithly's own page or script, or reported by the business's site or server. */
  provenance: 'observed' | 'reported';
  /** A consented visit, or only the arrival context of the submission. */
  basis: 'session' | 'context';
};
export type Attribution = { first: Touch | null; converting: Touch | null };
/**
 * An attribution, and the visit it was read from. The visit is only for `markConverted` in the
 * same request: it is never stored with a submission or a conversion.
 */
export type ResolvedAttribution = { attribution: Attribution; visitId?: string };

export type AttributionInput = {
  websiteId: string;
  environment: 'production' | 'development';
  /** A visit reference, untrusted until it is found in this website environment. */
  session?: unknown;
  /** How the submission arrived, untrusted, and used only while arrival context is on. */
  context?: unknown;
  contextProvenance: Touch['provenance'];
  sessionProvenance: Touch['provenance'];
  now: Date;
};

const fromSession = (session: AnalyticsSession, provenance: Touch['provenance']): Touch => ({
  channel: session.channel,
  ...(session.utm && { utm: session.utm }),
  landingPath: session.landingPath,
  ...(session.referrerHost && { referrerHost: session.referrerHost }),
  provenance,
  basis: 'session',
});

const fromContext = (
  context: ArrivalContext,
  provenance: Touch['provenance'],
  ownHosts: readonly string[],
): Touch | null => {
  const utm = normaliseTags(context.utm);
  const referrerHost = normaliseReferrer(context.referrer, ownHosts);
  // Without tags or an outside referrer, the page a form was sent from says nothing about where the
  // visitor came from: no touch, so it counts as "no source", never as direct.
  if (!utm && !referrerHost) {
    return null;
  }
  const landingPath = context.landingPath ? normalisePath(context.landingPath) : null;
  return {
    channel: channelOf({ utm, referrer: referrerHost }),
    ...(utm && { utm }),
    ...(landingPath && { landingPath }),
    ...(referrerHost && { referrerHost }),
    provenance,
    basis: 'context',
  };
};

/**
 * Links a submission to where it came from. Optional in every way: a missing, malformed,
 * expired or foreign reference, a slow database or any error gives no attribution, and the
 * submission is accepted exactly as it would be without one. It reads before the intake
 * transaction; inside it, only `markConverted` writes, to one visit.
 */
@Injectable()
export class AttributionResolver {
  constructor(
    private readonly analytics: AnalyticsRepository,
    private readonly websites: WebsiteCatalog,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /**
   * Marks a visit as converted, inside the transaction that accepts its response, so the two are
   * kept or lost together. Once is enough: a visit with several responses converted once. A visit
   * deleted since, or from before this was recorded, is left alone.
   */
  async markConverted(scope: WorkspaceScope, visitId: string, session: ClientSession) {
    await this.analytics
      .sessions(scope)
      .updateOne({ _id: visitId, converted: false }, { $set: { converted: true } }, { session });
  }

  async resolve(
    scope: WorkspaceScope,
    input: AttributionInput,
  ): Promise<ResolvedAttribution | null> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), resolveTimeoutMs);
    });
    try {
      return await Promise.race([this.find(scope, input), timeout]);
    } catch (error) {
      this.logger.warn({ event: 'attribution_failed', ...describeError(error) });
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async find(
    scope: WorkspaceScope,
    input: AttributionInput,
  ): Promise<ResolvedAttribution | null> {
    const reference = analyticsReference.safeParse(input.session);
    const parsed = this.config.analytics.arrivalContext
      ? arrivalContext.safeParse(input.context)
      : null;
    if (!reference.success && !parsed?.success) {
      return null;
    }
    const [website, environment, hostnames] = await Promise.all([
      this.websites.find(scope, input.websiteId),
      this.websites
        .environments(scope, input.websiteId)
        .then((list) => list.find((item) => item.environment === input.environment)),
      this.websites.verifiedHostnames(scope, input.websiteId),
    ]);
    // The website's owners can choose not to record arrival context without consent.
    const context = parsed?.success && website && websiteAnalyticsOf(website).arrivalContext;
    const contextTouch =
      context && parsed.success
        ? fromContext(parsed.data, input.contextProvenance, hostnames)
        : null;
    const sessions = this.analytics.sessions(scope);
    const session =
      reference.success && environment
        ? await sessions.findOne(
            {
              environmentId: environment._id,
              sessionId: reference.data,
              lastSeenAt: { $gte: new Date(input.now.getTime() - sessionWindowMs) },
            },
            { maxTimeMS: resolveTimeoutMs },
          )
        : null;
    if (!session) {
      return contextTouch
        ? { attribution: { first: contextTouch, converting: contextTouch } }
        : null;
    }
    const earliest = await sessions.findOne(
      { environmentId: session.environmentId, visitorId: session.visitorId },
      { sort: { startedAt: 1 }, maxTimeMS: resolveTimeoutMs },
    );
    return {
      attribution: {
        first: fromSession(earliest ?? session, input.sessionProvenance),
        converting: fromSession(session, input.sessionProvenance),
      },
      visitId: session._id,
    };
  }
}
