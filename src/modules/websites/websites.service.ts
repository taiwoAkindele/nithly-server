import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Injectable, Inject } from '@nestjs/common';
import {
  createWebsite,
  hostnameProblems,
  normalizeHostname,
  releaseDomain,
  renameWebsite,
  setWebsiteDomain,
  type ProductionBlocker,
  type VerificationResult,
  type Website as WebsiteView,
  type WebsitePageQuery,
  type WebsiteRow,
} from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import type { z } from 'zod';
import { ApiException } from '../../common/http.js';
import { rateLimit } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { type Config, CONFIG } from '../../config/config.js';
import { UsersRepository } from '../../core/users.repository.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database, duplicateOn } from '../../database/database.js';
import { AccessService, allows, missingWorkspace } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { matchesText, paginate } from '../../common/pagination.js';
import { workspacePolicy } from '../../core/workspace-policy.js';
import { ApiKeyRecords } from '../api-keys/index.js';
import { DomainLookup } from './domain-lookup.js';
import {
  type DomainVerification,
  type VerificationOutcome,
  visitPausesKept,
  type Website,
  type WebsiteDomain,
  websiteIndexes,
  WebsitesRepository,
} from './websites.repository.js';

const verificationLifetime = 7 * 24 * 60 * 60_000;
const liveStatuses: WebsiteDomain['status'][] = ['unverified', 'verified'];
const releasedShown = 10;

export const recordName = (hostname: string) => `_nithly-verification.${hostname}`;
export const recordValue = (token: string) => `nithly-verification=${token}`;
const digestOf = (name: string, hostname: string) =>
  createHash('sha256')
    .update(JSON.stringify([name, hostname]))
    .digest('hex');

const websiteMissing = () => new ApiException(404, 'not_found', 'Website not found.');
const domainNotFound = () => new ApiException(404, 'not_found', 'Domain not found.');
const archivedRefusal = () =>
  new ApiException(
    409,
    'website_archived',
    'This website is archived. Restore it to make changes.',
  );
const staleRefusal = () =>
  new ApiException(
    409,
    'stale_website',
    'This website changed since you opened it. Reload the page and try again.',
  );
const limitRefusal = (limit: number) =>
  new ApiException(
    409,
    'website_limit',
    `This workspace has reached its limit of ${limit.toLocaleString('en')} active websites. Archive one to add another.`,
  );
const existsRefusal = () =>
  new ApiException(
    409,
    'website_exists',
    'Another website in this workspace already uses this domain.',
  );
const verifiedRefusal = () =>
  new ApiException(
    409,
    'domain_verified',
    'This domain is verified. Release it before setting a different domain.',
  );
const domainMissing = () =>
  new ApiException(409, 'domain_missing', 'This website has no domain. Set one first.');
const noActiveCode = () =>
  new ApiException(
    409,
    'no_active_verification',
    'There’s no verification code to check. Get a new code first.',
  );

/** Thrown inside a transaction when a concurrent change already settled the outcome. */
class Settled extends Error {}

const newChallenge = (
  domain: Pick<WebsiteDomain, '_id' | 'orgId' | 'websiteId' | 'hostname'>,
  now: Date,
): DomainVerification => ({
  _id: randomUUID(),
  orgId: domain.orgId,
  websiteId: domain.websiteId,
  domainId: domain._id,
  hostname: domain.hostname,
  token: randomBytes(32).toString('base64url'),
  state: 'active',
  createdAt: now,
  expiresAt: new Date(now.getTime() + verificationLifetime),
  checkCount: 0,
});

/** What a DNS answer means for a challenge. */
const outcomeOf = (
  lookup: Awaited<ReturnType<DomainLookup['txt']>>,
  token: string,
): 'match' | Exclude<VerificationOutcome, 'claimed_elsewhere'> => {
  if (lookup.kind === 'failed') {
    return 'lookup_failed';
  }
  if (lookup.kind === 'missing') {
    return 'not_found';
  }
  if (lookup.values.includes(recordValue(token))) {
    return 'match';
  }
  return lookup.values.some((value) => value.startsWith('nithly-verification='))
    ? 'mismatch'
    : 'not_found';
};

@Injectable()
export class WebsitesService {
  constructor(
    private readonly rateLimitsRepository: RateLimitsRepository,
    private readonly websitesRepository: WebsitesRepository,
    private readonly workspacesRepository: WorkspacesRepository,
    private readonly usersRepository: UsersRepository,
    private readonly db: Database,
    @Inject(CONFIG) private readonly config: Config,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly apiKeys: ApiKeyRecords,
    private readonly lookup: DomainLookup,
  ) {}

  /** The server's own reading of a domain input; the browser's preview is only a preview. */
  hostname(input: string) {
    const result = normalizeHostname(input, { allowReserved: this.config.surfaces.localInstance });
    if (!result.ok) {
      const message = hostnameProblems[result.reason];
      throw new ApiException(422, 'validation_failed', message, { domain: message });
    }
    return result.hostname;
  }

  private async usage(scope: WorkspaceScope, limit: number, session?: ClientSession) {
    const active = await this.websitesRepository
      .websites(scope)
      .countDocuments({ status: 'active' }, session ? { session } : {});
    return { limit, active, available: Math.max(0, limit - active) };
  }

  /**
   * Writes the workspace inside the transaction, so every change that counts websites, and an
   * operator's change to the limit, serializes with the others. Returns the effective limit.
   */
  private async lockLimit(scope: WorkspaceScope, session: ClientSession) {
    const organization = await this.workspacesRepository
      .organizations(scope)
      .findOneAndUpdate(
        { _id: scope.orgId },
        { $inc: { websiteRevision: 1 } },
        { session, returnDocument: 'after' },
      );
    if (!organization) {
      throw missingWorkspace();
    }
    return workspacePolicy(this.config, organization).websiteLimit;
  }

  /**
   * Claims the website for a change: raises its revision under the given conditions, so any
   * concurrent change to the same website conflicts and is retried against the new state.
   */
  private async lockWebsite(
    scope: WorkspaceScope,
    websiteId: string,
    session: ClientSession,
    condition: { active?: true; revision?: number } = {},
  ) {
    const { orgId } = scope;
    const updated = await this.websitesRepository.websites(scope).findOneAndUpdate(
      {
        _id: websiteId,
        orgId,
        ...(condition.active && { status: 'active' as const }),
        ...(condition.revision !== undefined && { revision: condition.revision }),
      },
      { $inc: { revision: 1 }, $set: { updatedAt: new Date() } },
      { session, returnDocument: 'after' },
    );
    if (updated) {
      return updated;
    }
    const current = await this.websitesRepository
      .websites(scope)
      .findOne({ _id: websiteId, orgId }, { session });
    if (!current) {
      throw websiteMissing();
    }
    if (condition.active && current.status !== 'active') {
      throw archivedRefusal();
    }
    throw staleRefusal();
  }

  private liveDomain(scope: WorkspaceScope, websiteId: string, session?: ClientSession) {
    return this.websitesRepository
      .websiteDomains(scope)
      .findOne(
        { websiteId, primary: true, status: { $in: liveStatuses } },
        session ? { session } : {},
      );
  }

  private async addDomain(
    scope: WorkspaceScope,
    website: Website,
    hostname: string,
    session: ClientSession,
    now: Date,
  ) {
    const domain: WebsiteDomain = {
      _id: randomUUID(),
      orgId: website.orgId,
      websiteId: website._id,
      hostname,
      primary: true,
      status: 'unverified',
      createdAt: now,
    };
    try {
      await this.websitesRepository.websiteDomains(scope).insertOne(domain, { session });
    } catch (error) {
      if (duplicateOn(error, websiteIndexes.liveHostname)) {
        throw existsRefusal();
      }
      throw error;
    }
    await this.websitesRepository.domainVerifications(scope).insertOne(newChallenge(domain, now), {
      session,
    });
    return domain;
  }

  /** Takes a live domain out of use: it becomes history and its code stops working. */
  private async retireDomain(
    scope: WorkspaceScope,
    domain: WebsiteDomain,
    reason: NonNullable<WebsiteDomain['releaseReason']>,
    session: ClientSession,
    now: Date,
  ) {
    const released = await this.websitesRepository
      .websiteDomains(scope)
      .updateOne(
        { _id: domain._id, status: domain.status },
        { $set: { status: 'released', releasedAt: now, releaseReason: reason } },
        { session },
      );
    if (released.modifiedCount !== 1) {
      throw staleRefusal();
    }
    await this.websitesRepository
      .domainVerifications(scope)
      .updateMany(
        { domainId: domain._id, state: 'active' },
        { $set: { state: 'superseded' } },
        { session },
      );
  }

  /** The website as the caller may see it. The DNS record only goes to people who may verify. */
  private async view(
    scope: WorkspaceScope,
    websiteId: string,
    canVerify: boolean,
  ): Promise<WebsiteView> {
    const { orgId } = scope;
    const website = await this.websitesRepository
      .websites(scope)
      .findOne({ _id: websiteId, orgId });
    if (!website) {
      throw websiteMissing();
    }
    const [live, released, environments, creator] = await Promise.all([
      this.websitesRepository
        .websiteDomains(scope)
        .find({ orgId, websiteId, status: { $in: liveStatuses } })
        .sort({ createdAt: 1 })
        .limit(5)
        .toArray(),
      this.websitesRepository
        .websiteDomains(scope)
        .find({ orgId, websiteId, status: 'released' })
        .sort({ releasedAt: -1, _id: 1 })
        .limit(releasedShown)
        .toArray(),
      this.websitesRepository
        .websiteEnvironments(scope)
        .find({ orgId, websiteId })
        .sort({ environment: -1 })
        .toArray(),
      this.usersRepository.users.findOne(
        { _id: website.createdBy },
        { projection: { email: 1, firstName: 1, lastName: 1 } },
      ),
    ]);
    const challenges = await this.websitesRepository
      .domainVerifications(scope)
      .find({ orgId, domainId: { $in: live.map((domain) => domain._id) }, state: 'active' })
      .toArray();
    const now = Date.now();

    const domains = live.map((domain) => {
      const challenge = challenges.find((item) => item.domainId === domain._id);
      const expired = challenge ? challenge.expiresAt.getTime() <= now : false;
      return {
        id: domain._id,
        hostname: domain.hostname,
        status: domain.status === 'verified' ? ('verified' as const) : ('unverified' as const),
        verifiedAt: domain.verifiedAt?.toISOString() ?? null,
        verification:
          domain.status === 'unverified' && challenge
            ? {
                expiresAt: challenge.expiresAt.toISOString(),
                expired,
                lastCheckedAt: challenge.lastCheckedAt?.toISOString() ?? null,
                lastResult: challenge.lastResult ?? null,
                record:
                  canVerify && !expired
                    ? { name: recordName(domain.hostname), value: recordValue(challenge.token) }
                    : null,
              }
            : null,
      };
    });
    const domainVerified = domains.some((domain) => domain.status === 'verified');
    const blockers: ProductionBlocker[] = [
      ...(website.status === 'archived' ? (['archived'] as const) : []),
      ...(domains.length === 0 ? (['no_domain'] as const) : []),
      ...(domains.length > 0 && !domainVerified ? (['domain_unverified'] as const) : []),
    ];
    const creatorName = [creator?.firstName, creator?.lastName].filter(Boolean).join(' ').trim();

    return {
      id: website._id,
      name: website.name,
      status: website.status,
      revision: website.revision,
      createdAt: website.createdAt.toISOString(),
      createdBy: creator
        ? { id: creator._id, name: creatorName || null, email: creator.email }
        : null,
      archivedAt: website.archivedAt?.toISOString() ?? null,
      domains,
      releasedDomains: released.map((domain) => ({
        id: domain._id,
        hostname: domain.hostname,
        releasedAt: (domain.releasedAt ?? domain.createdAt).toISOString(),
        reason: domain.releaseReason ?? 'owner_released',
      })),
      readiness: { domainVerified, productionEligible: blockers.length === 0, blockers },
      environments: environments.map((environment) => ({
        id: environment._id,
        environment: environment.environment,
      })),
    };
  }

  private async viewFor(orgId: string, userId: string, websiteId: string) {
    const scope = await this.access.require(orgId, userId, 'websites.read');
    return this.view(scope, websiteId, allows(scope.membership, 'websites.verify'));
  }

  async list(orgId: string, userId: string, query: WebsitePageQuery) {
    const scope = await this.access.require(orgId, userId, 'websites.read');
    const organization = await this.workspacesRepository
      .organizations(scope)
      .findOne({ _id: orgId });
    if (!organization) {
      throw missingWorkspace();
    }
    type Row = Omit<WebsiteRow, 'createdAt' | 'productionEligible'> & { createdAt: Date };
    const result = await paginate<Row>(
      (pipeline, options) =>
        this.websitesRepository
          .websites(scope)
          .aggregate<{ items: Row[]; count: { total: number }[] }>(pipeline, options)
          .toArray(),
      [
        { $match: { orgId, status: query.status } },
        {
          $lookup: {
            from: this.websitesRepository.websiteDomains(scope).collectionName,
            localField: '_id',
            foreignField: 'websiteId',
            pipeline: [
              { $match: { orgId, primary: true, status: { $in: liveStatuses } } },
              { $project: { hostname: 1, status: 1 } },
            ],
            as: 'domain',
          },
        },
        { $set: { domain: { $first: '$domain' } } },
        {
          $set: {
            hostname: { $ifNull: ['$domain.hostname', null] },
            domainStatus: { $ifNull: ['$domain.status', null] },
            nameOrder: { $toLower: '$name' },
          },
        },
        ...matchesText(query.q, ['name', 'hostname']),
      ],
      query,
      { name: 'nameOrder', createdAt: 'createdAt' }[query.sort],
      { _id: 0, id: '$_id', name: 1, status: 1, hostname: 1, domainStatus: 1, createdAt: 1 },
    );
    const usage = await this.usage(scope, workspacePolicy(this.config, organization).websiteLimit);
    return {
      ...result,
      items: result.items.map(({ createdAt, ...row }) => ({
        ...row,
        productionEligible: row.status === 'active' && row.domainStatus === 'verified',
        createdAt: createdAt.toISOString(),
      })),
      usage,
    };
  }

  get(orgId: string, userId: string, websiteId: string) {
    return this.viewFor(orgId, userId, websiteId);
  }

  async create(
    orgId: string,
    userId: string,
    input: z.infer<typeof createWebsite>,
    context: string,
  ): Promise<{ website: WebsiteView; replayed: boolean }> {
    const scope = await this.access.require(orgId, userId, 'websites.create');
    const hostname = this.hostname(input.domain);
    const requestDigest = digestOf(input.name, hostname);
    const key = { orgId, createdBy: userId, operationId: input.operationId };
    const replay = (previous: Website) => {
      if (previous.requestDigest !== requestDigest) {
        throw new ApiException(
          409,
          'operation_conflict',
          'This request was already used with different details.',
        );
      }
      return { websiteId: previous._id, replayed: true };
    };

    let outcome: { websiteId: string; replayed: boolean };
    try {
      outcome = await this.db.transaction(async (session) => {
        const scope = await this.access.require(orgId, userId, 'websites.create', {
          session,
          lock: true,
        });
        const limit = await this.lockLimit(scope, session);
        const previous = await this.websitesRepository.websites(scope).findOne(key, { session });
        if (previous) {
          return replay(previous);
        }
        if (!(await this.usage(scope, limit, session)).available) {
          throw limitRefusal(limit);
        }
        const now = new Date();
        const website: Website = {
          _id: randomUUID(),
          ...key,
          name: input.name,
          status: 'active',
          createdAt: now,
          updatedAt: now,
          revision: 0,
          requestDigest,
          visitAnalytics: { enabled: true },
          analytics: { enabled: false },
        };
        await this.websitesRepository.websites(scope).insertOne(website, { session });
        await this.addDomain(scope, website, hostname, session, now);
        await this.websitesRepository.websiteEnvironments(scope).insertMany(
          (['production', 'development'] as const).map((environment) => ({
            _id: randomUUID(),
            orgId,
            websiteId: website._id,
            environment,
            createdAt: now,
          })),
          { session },
        );
        await this.audit.record(session, {
          scope: 'workspace',
          orgId,
          actorUserId: userId,
          action: 'website.created',
          resource: { type: 'website', id: website._id },
          details: { name: website.name, hostname },
          requestId: context,
        });
        return { websiteId: website._id, replayed: false };
      });
    } catch (error) {
      if (!duplicateOn(error, websiteIndexes.websiteOperation)) {
        throw error;
      }
      const previous = await this.websitesRepository.websites(scope).findOne(key);
      if (!previous) {
        throw error;
      }
      outcome = replay(previous);
    }
    return {
      website: await this.viewFor(orgId, userId, outcome.websiteId),
      replayed: outcome.replayed,
    };
  }

  async rename(
    orgId: string,
    userId: string,
    websiteId: string,
    { revision, name }: z.infer<typeof renameWebsite>,
    context: string,
  ) {
    await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'websites.update', {
        session,
        lock: true,
      });
      const website = await this.lockWebsite(scope, websiteId, session, { active: true, revision });
      if (website.name === name) {
        return;
      }
      await this.websitesRepository
        .websites(scope)
        .updateOne({ _id: websiteId, orgId }, { $set: { name } }, { session });
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'website.renamed',
        resource: { type: 'website', id: websiteId },
        details: { previousName: website.name, name },
        requestId: context,
      });
    });
    return this.viewFor(orgId, userId, websiteId);
  }

  /** Sets the website's domain: a first one, one after a release, or a correction while unverified. */
  async setDomain(
    orgId: string,
    userId: string,
    websiteId: string,
    { revision, domain }: z.infer<typeof setWebsiteDomain>,
    context: string,
  ) {
    await this.access.require(orgId, userId, 'websites.update');
    const hostname = this.hostname(domain);
    await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'websites.update', {
        session,
        lock: true,
      });
      const website = await this.lockWebsite(scope, websiteId, session, { active: true, revision });
      const live = await this.liveDomain(scope, websiteId, session);
      if (live?.hostname === hostname) {
        return;
      }
      if (live?.status === 'verified') {
        throw verifiedRefusal();
      }
      const now = new Date();
      if (live) {
        await this.retireDomain(scope, live, 'domain_changed', session, now);
      }
      await this.addDomain(scope, website, hostname, session, now);
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'website.domain_set',
        resource: { type: 'website', id: websiteId },
        details: { hostname, previousHostname: live?.hostname ?? null },
        requestId: context,
      });
    });
    return this.viewFor(orgId, userId, websiteId);
  }

  async issueCode(orgId: string, userId: string, websiteId: string, context: string) {
    await this.access.require(orgId, userId, 'websites.verify');
    await rateLimit(
      this.rateLimitsRepository,
      'website-verification:issue',
      websiteId,
      10,
      60 * 60_000,
    );
    await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'websites.verify', {
        session,
        lock: true,
      });
      await this.lockWebsite(scope, websiteId, session, { active: true });
      const live = await this.liveDomain(scope, websiteId, session);
      if (!live) {
        throw domainMissing();
      }
      if (live.status === 'verified') {
        throw verifiedRefusal();
      }
      await this.websitesRepository
        .domainVerifications(scope)
        .updateMany(
          { domainId: live._id, state: 'active' },
          { $set: { state: 'superseded' } },
          { session },
        );
      await this.websitesRepository
        .domainVerifications(scope)
        .insertOne(newChallenge(live, new Date()), {
          session,
        });
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'website.verification_issued',
        resource: { type: 'website', id: websiteId },
        details: { hostname: live.hostname },
        requestId: context,
      });
    });
    return this.viewFor(orgId, userId, websiteId);
  }

  /**
   * Looks up the record outside any transaction, then commits success only if the same code is
   * still active and unexpired, the website still active and the caller still allowed.
   */
  async check(
    orgId: string,
    userId: string,
    websiteId: string,
    context: string,
  ): Promise<{ result: VerificationResult; website: WebsiteView }> {
    const scope = await this.access.require(orgId, userId, 'websites.verify');
    await rateLimit(
      this.rateLimitsRepository,
      'website-verification:check',
      websiteId,
      10,
      10 * 60_000,
    );
    await rateLimit(
      this.rateLimitsRepository,
      'website-verification:user',
      userId,
      60,
      60 * 60_000,
    );
    const answer = (result: VerificationResult) =>
      this.viewFor(orgId, userId, websiteId).then((website) => ({ result, website }));

    const website = await this.websitesRepository
      .websites(scope)
      .findOne({ _id: websiteId, orgId });
    if (!website) {
      throw websiteMissing();
    }
    if (website.status !== 'active') {
      throw archivedRefusal();
    }
    const live = await this.liveDomain(scope, websiteId);
    if (!live) {
      throw domainMissing();
    }
    if (live.status === 'verified') {
      return answer('verified');
    }
    const challenge = await this.websitesRepository.domainVerifications(scope).findOne({
      domainId: live._id,
      state: 'active',
    });
    if (!challenge) {
      throw noActiveCode();
    }
    if (challenge.expiresAt.getTime() <= Date.now()) {
      return answer('expired');
    }

    const outcome = outcomeOf(await this.lookup.txt(recordName(live.hostname)), challenge.token);
    const note = (result: VerificationOutcome) =>
      this.websitesRepository
        .domainVerifications(scope)
        .updateOne(
          { _id: challenge._id, state: 'active' },
          { $set: { lastCheckedAt: new Date(), lastResult: result }, $inc: { checkCount: 1 } },
        );
    if (outcome !== 'match') {
      await note(outcome);
      return answer(outcome);
    }

    try {
      await this.db.transaction(async (session) => {
        const locked = await this.access.require(orgId, userId, 'websites.verify', {
          session,
          lock: true,
        });
        await this.lockWebsite(locked, websiteId, session, { active: true });
        const now = new Date();
        const won = await this.websitesRepository.domainVerifications(locked).findOneAndUpdate(
          { _id: challenge._id, state: 'active', expiresAt: { $gt: now } },
          {
            $set: { state: 'succeeded', lastCheckedAt: now },
            $unset: { lastResult: '' },
            $inc: { checkCount: 1 },
          },
          { session },
        );
        if (!won) {
          throw new Settled();
        }
        const verified = await this.websitesRepository
          .websiteDomains(locked)
          .updateOne(
            { _id: live._id, status: 'unverified' },
            { $set: { status: 'verified', verifiedAt: now } },
            { session },
          );
        if (verified.modifiedCount !== 1) {
          throw new Settled();
        }
        await this.audit.record(session, {
          scope: 'workspace',
          orgId,
          actorUserId: userId,
          action: 'website.domain_verified',
          resource: { type: 'website', id: websiteId },
          details: { hostname: live.hostname },
          requestId: context,
        });
      });
      return answer('verified');
    } catch (error) {
      if (duplicateOn(error, websiteIndexes.verifiedHostname)) {
        await note('claimed_elsewhere');
        return answer('claimed_elsewhere');
      }
      if (error instanceof Settled) {
        return answer(await this.settled(scope, live._id, challenge._id));
      }
      throw error;
    }
  }

  /** What a check reports when a concurrent change decided the challenge first. */
  private async settled(
    scope: WorkspaceScope,
    domainId: string,
    challengeId: string,
  ): Promise<VerificationResult> {
    const domain = await this.websitesRepository.websiteDomains(scope).findOne({ _id: domainId });
    if (domain?.status === 'verified') {
      return 'verified';
    }
    const challenge = await this.websitesRepository.domainVerifications(scope).findOne({
      _id: challengeId,
    });
    if (challenge?.state === 'active' && challenge.expiresAt.getTime() <= Date.now()) {
      return 'expired';
    }
    return 'code_replaced';
  }

  async archive(orgId: string, userId: string, websiteId: string, context: string) {
    await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'websites.lifecycle', {
        session,
        lock: true,
      });
      const now = new Date();
      const archived = await this.websitesRepository.websites(scope).findOneAndUpdate(
        { _id: websiteId, orgId, status: 'active' },
        {
          $set: { status: 'archived', archivedAt: now, archivedBy: userId, updatedAt: now },
          $inc: { revision: 1 },
        },
        { session },
      );
      if (!archived) {
        if (
          !(await this.websitesRepository
            .websites(scope)
            .findOne({ _id: websiteId, orgId }, { session }))
        ) {
          throw websiteMissing();
        }
        return;
      }
      await this.apiKeys.revokeWebsite(scope, websiteId, userId, context, now, session);
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'website.archived',
        resource: { type: 'website', id: websiteId },
        requestId: context,
      });
    });
    return this.viewFor(orgId, userId, websiteId);
  }

  async restore(orgId: string, userId: string, websiteId: string, context: string) {
    await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'websites.lifecycle', {
        session,
        lock: true,
      });
      const limit = await this.lockLimit(scope, session);
      const website = await this.websitesRepository
        .websites(scope)
        .findOne({ _id: websiteId, orgId }, { session });
      if (!website) {
        throw websiteMissing();
      }
      if (website.status === 'active') {
        return;
      }
      if (!(await this.usage(scope, limit, session)).available) {
        throw limitRefusal(limit);
      }
      await this.websitesRepository.websites(scope).updateOne(
        { _id: websiteId, orgId, status: 'archived' },
        {
          $set: { status: 'active', updatedAt: new Date() },
          $unset: { archivedAt: '', archivedBy: '' },
          $inc: { revision: 1 },
          ...(website.archivedAt && {
            $push: {
              visitPauses: {
                $each: [{ from: website.archivedAt, to: new Date() }],
                $slice: -visitPausesKept,
              },
            },
          }),
        },
        { session },
      );
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'website.restored',
        resource: { type: 'website', id: websiteId },
        requestId: context,
      });
    });
    return this.viewFor(orgId, userId, websiteId);
  }

  /** Gives up a domain, verified or not. Allowed while archived, so a claim is never stuck. */
  async release(
    orgId: string,
    userId: string,
    websiteId: string,
    domainId: string,
    { confirmHostname }: z.infer<typeof releaseDomain>,
    context: string,
  ) {
    await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'websites.lifecycle', {
        session,
        lock: true,
      });
      await this.lockWebsite(scope, websiteId, session);
      const domain = await this.websitesRepository
        .websiteDomains(scope)
        .findOne({ _id: domainId, orgId, websiteId }, { session });
      if (!domain) {
        throw domainNotFound();
      }
      if (domain.status === 'released') {
        return;
      }
      if (confirmHostname.toLowerCase() !== domain.hostname) {
        const message = 'Type the domain exactly as shown to confirm.';
        throw new ApiException(422, 'validation_failed', message, { confirmHostname: message });
      }
      await this.retireDomain(scope, domain, 'owner_released', session, new Date());
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'website.domain_released',
        resource: { type: 'website', id: websiteId },
        details: { hostname: domain.hostname, wasVerified: domain.status === 'verified' },
        requestId: context,
      });
    });
    return this.viewFor(orgId, userId, websiteId);
  }
}
