import { Injectable } from '@nestjs/common';
import { type AnalyticsChannel, analyticsReference } from '@nithly/contracts';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { describeError, Logger } from '../../platform/logging/logger.js';
import { WebsiteCatalog } from '../websites/index.js';
import { type AnalyticsSession, AnalyticsRepository, type Tags } from './analytics.repository.js';

/** How long after a visit's last activity a submission may still be linked to it. */
const sessionWindowMs = 24 * 60 * 60_000;
/** Attribution waits at most this long; intake then carries on without it. */
const resolveTimeoutMs = 250;

/**
 * Where one conversion came from, under one model. Nothing here identifies a person or a
 * browser: no visitor or session reference is ever kept on a submission or a conversion. Which
 * visit a response was sent in is kept apart, by `VisitOutcomes`.
 */
export type Touch = {
  channel: AnalyticsChannel;
  utm?: Tags;
  landingPath?: string;
  referrerHost?: string;
  /** Seen by Nithly's own page or script, or reported by the business's site or server. */
  provenance: 'observed' | 'reported';
  /**
   * A consented visit. `context`: recorded without one, by servers that still did so; nothing new
   * is.
   */
  basis: 'session' | 'context';
};
export type Attribution = { first: Touch | null; converting: Touch | null };
/**
 * An attribution, and the visit it was read from. The visit is only for `VisitOutcomes.record`
 * in the same request: it is never stored on a submission or a conversion.
 */
export type ResolvedAttribution = { attribution: Attribution; visitId?: string };

export type AttributionInput = {
  websiteId: string;
  environment: 'production' | 'development';
  /** A visit reference, untrusted until it is found in this website environment. */
  session?: unknown;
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

/**
 * Links a submission to where it came from, by the visit it was sent in, which exists only with
 * the visitor's consent to analytics. Without one there is no source, and nothing about how they
 * arrived is kept, whoever sends it. Optional in every way: a missing, malformed,
 * expired or foreign reference, a slow database or any error gives no attribution, and the
 * submission is accepted exactly as it would be without one. It only reads, before the intake
 * transaction.
 */
@Injectable()
export class AttributionResolver {
  constructor(
    private readonly analytics: AnalyticsRepository,
    private readonly websites: WebsiteCatalog,
    private readonly logger: Logger,
  ) {}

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
    if (!reference.success) {
      return null;
    }
    const environments = await this.websites.environments(scope, input.websiteId);
    const environment = environments.find((item) => item.environment === input.environment);
    if (!environment) {
      return null;
    }
    const sessions = this.analytics.sessions(scope);
    const session = await sessions.findOne(
      {
        environmentId: environment._id,
        sessionId: reference.data,
        lastSeenAt: { $gte: new Date(input.now.getTime() - sessionWindowMs) },
      },
      { maxTimeMS: resolveTimeoutMs },
    );
    if (!session) {
      return null;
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
