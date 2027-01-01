import { Inject, Injectable } from '@nestjs/common';
import type { AnalyticsChannel } from '@nithly/contracts';
import { type Config, CONFIG } from '../../config/config.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { describeError, Logger } from '../../platform/logging/logger.js';
import { WebsiteCatalog } from '../websites/index.js';
import { type AnalyticsSession, AnalyticsRepository, type Tags } from './analytics.repository.js';
import { normalisePath, type PathRules, pathRules } from './path-rules.js';
import { readVisitReference, worksNow } from './visit-references.js';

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
 * An attribution, and the visit it was read from. The visit, and what makes the reference work
 * only once, are for `VisitOutcomes.record` in the same request: the attribution counts only if
 * that ties the response to the visit. Neither is stored on a submission or a conversion.
 */
export type ResolvedAttribution = { attribution: Attribution; visitId: string; once: string };

export type AttributionInput = {
  websiteId: string;
  environment: 'production' | 'development';
  /**
   * The reference made as the form was sent, untrusted until its visit is found in this website
   * environment. See visit-references.ts.
   */
  session?: unknown;
  sessionProvenance: Touch['provenance'];
  now: Date;
};

/** The page is cleaned again: the website may have a rule now that it hadn't as the visit began. */
const fromSession = (
  session: AnalyticsSession,
  provenance: Touch['provenance'],
  rules: PathRules,
): Touch => ({
  channel: session.channel,
  ...(session.utm && { utm: session.utm }),
  landingPath: normalisePath(session.landingPath, rules) ?? '/',
  ...(session.referrerHost && { referrerHost: session.referrerHost }),
  provenance,
  basis: 'session',
});

/**
 * Links a submission to where it came from, by the visit it was sent in, which exists only with
 * the visitor's consent to analytics, and by a reference that was made while that consent stood.
 * Without them there is no source, and nothing about how they arrived is kept, whoever sends it.
 * Optional in every way: a missing, malformed, late, repeated or foreign reference, a withdrawn
 * visit, a slow database or any error gives no attribution, and the submission is accepted exactly
 * as it would be without one. It only reads, before the intake transaction, which checks again.
 */
@Injectable()
export class AttributionResolver {
  constructor(
    private readonly analytics: AnalyticsRepository,
    private readonly websites: WebsiteCatalog,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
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
    const reference = this.config.analytics.enabled && readVisitReference(input.session);
    if (!reference) {
      return null;
    }
    const [environments, hiddenPaths] = await Promise.all([
      this.websites.environments(scope, input.websiteId),
      this.websites.hiddenPaths(scope, input.websiteId),
    ]);
    const environment = environments.find((item) => item.environment === input.environment);
    if (!environment) {
      return null;
    }
    const sessions = this.analytics.sessions(scope);
    const session = await sessions.findOne(
      {
        environmentId: environment._id,
        handle: reference.handle,
        withdrawnAt: { $exists: false },
        lastSeenAt: { $gte: new Date(input.now.getTime() - sessionWindowMs) },
      },
      { maxTimeMS: resolveTimeoutMs },
    );
    if (!session?.beganAt || !worksNow(session.beganAt, reference.madeAfterMs, input.now)) {
      return null;
    }
    const earliest = await sessions.findOne(
      { environmentId: session.environmentId, visitorId: session.visitorId },
      { sort: { startedAt: 1 }, maxTimeMS: resolveTimeoutMs },
    );
    const rules = pathRules(hiddenPaths);
    return {
      attribution: {
        first: fromSession(earliest ?? session, input.sessionProvenance, rules),
        converting: fromSession(session, input.sessionProvenance, rules),
      },
      visitId: session._id,
      once: reference.once,
    };
  }
}
