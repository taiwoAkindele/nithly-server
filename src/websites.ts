import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Injectable,
  Inject,
  Module,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  createWebsite,
  hostnameProblems,
  id,
  normalizeHostname,
  releaseDomain,
  renameWebsite,
  setWebsiteDomain,
  websitePageQuery,
  type ProductionBlocker,
  type VerificationResult,
  type Website as WebsiteView,
  type WebsitePageQuery,
  type WebsiteRow,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { ClientSession } from 'mongodb';
import type { z } from 'zod';
import { AccessModule, AccessService, allows, missingWorkspace } from './access.js';
import { AuditModule, AuditService } from './audit.js';
import { AuthModule, AuthService } from './auth.js';
import { CONFIG, type Config } from './config.js';
import {
  Database,
  duplicateOn,
  indexes,
  type DomainVerification,
  type VerificationOutcome,
  type Website,
  type WebsiteDomain,
} from './database.js';
import { DomainLookup } from './domain-lookup.js';
import { ApiException, requestId, Validate } from './http.js';
import { rateLimit } from './rate-limit.js';
import { matchesText, paginate } from './team-directory.js';
import { workspacePolicy } from './workspace-policy.js';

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
    private readonly db: Database,
    @Inject(CONFIG) private readonly config: Config,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly lookup: DomainLookup,
  ) {}

  /** The server's own reading of a domain input; the browser's preview is only a preview. */
  hostname(input: string) {
    const result = normalizeHostname(input, { allowReserved: !this.config.production });
    if (!result.ok) {
      const message = hostnameProblems[result.reason];
      throw new ApiException(422, 'validation_failed', message, { domain: message });
    }
    return result.hostname;
  }

  private async usage(orgId: string, limit: number, session?: ClientSession) {
    const active = await this.db.websites.countDocuments(
      { orgId, status: 'active' },
      session ? { session } : {},
    );
    return { limit, active, available: Math.max(0, limit - active) };
  }

  /**
   * Writes the workspace inside the transaction, so every change that counts websites, and an
   * operator's change to the limit, serializes with the others. Returns the effective limit.
   */
  private async lockLimit(orgId: string, session: ClientSession) {
    const organization = await this.db.organizations.findOneAndUpdate(
      { _id: orgId },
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
    orgId: string,
    websiteId: string,
    session: ClientSession,
    condition: { active?: true; revision?: number } = {},
  ) {
    const updated = await this.db.websites.findOneAndUpdate(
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
    const current = await this.db.websites.findOne({ _id: websiteId, orgId }, { session });
    if (!current) {
      throw websiteMissing();
    }
    if (condition.active && current.status !== 'active') {
      throw archivedRefusal();
    }
    throw staleRefusal();
  }

  private liveDomain(orgId: string, websiteId: string, session?: ClientSession) {
    return this.db.websiteDomains.findOne(
      { orgId, websiteId, primary: true, status: { $in: liveStatuses } },
      session ? { session } : {},
    );
  }

  private async addDomain(website: Website, hostname: string, session: ClientSession, now: Date) {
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
      await this.db.websiteDomains.insertOne(domain, { session });
    } catch (error) {
      if (duplicateOn(error, indexes.liveHostname)) {
        throw existsRefusal();
      }
      throw error;
    }
    await this.db.domainVerifications.insertOne(newChallenge(domain, now), { session });
    return domain;
  }

  /** Takes a live domain out of use: it becomes history and its code stops working. */
  private async retireDomain(
    domain: WebsiteDomain,
    reason: NonNullable<WebsiteDomain['releaseReason']>,
    session: ClientSession,
    now: Date,
  ) {
    const released = await this.db.websiteDomains.updateOne(
      { _id: domain._id, status: domain.status },
      { $set: { status: 'released', releasedAt: now, releaseReason: reason } },
      { session },
    );
    if (released.modifiedCount !== 1) {
      throw staleRefusal();
    }
    await this.db.domainVerifications.updateMany(
      { domainId: domain._id, state: 'active' },
      { $set: { state: 'superseded' } },
      { session },
    );
  }

  /** The website as the caller may see it. The DNS record only goes to people who may verify. */
  async view(orgId: string, websiteId: string, canVerify: boolean): Promise<WebsiteView> {
    const website = await this.db.websites.findOne({ _id: websiteId, orgId });
    if (!website) {
      throw websiteMissing();
    }
    const [live, released, environments, creator] = await Promise.all([
      this.db.websiteDomains
        .find({ orgId, websiteId, status: { $in: liveStatuses } })
        .sort({ createdAt: 1 })
        .limit(5)
        .toArray(),
      this.db.websiteDomains
        .find({ orgId, websiteId, status: 'released' })
        .sort({ releasedAt: -1, _id: 1 })
        .limit(releasedShown)
        .toArray(),
      this.db.websiteEnvironments.find({ orgId, websiteId }).sort({ environment: -1 }).toArray(),
      this.db.users.findOne(
        { _id: website.createdBy },
        { projection: { email: 1, firstName: 1, lastName: 1 } },
      ),
    ]);
    const challenges = await this.db.domainVerifications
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
    const { role } = await this.access.require(orgId, userId, 'websites.read');
    return this.view(orgId, websiteId, allows(role, 'websites.verify'));
  }

  async list(orgId: string, userId: string, query: WebsitePageQuery) {
    await this.access.require(orgId, userId, 'websites.read');
    const organization = await this.db.organizations.findOne({ _id: orgId });
    if (!organization) {
      throw missingWorkspace();
    }
    type Row = Omit<WebsiteRow, 'createdAt' | 'productionEligible'> & { createdAt: Date };
    const result = await paginate<Row>(
      (pipeline, options) =>
        this.db.websites
          .aggregate<{ items: Row[]; count: { total: number }[] }>(pipeline, options)
          .toArray(),
      [
        { $match: { orgId, status: query.status } },
        {
          $lookup: {
            from: this.db.websiteDomains.collectionName,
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
    const usage = await this.usage(orgId, workspacePolicy(this.config, organization).websiteLimit);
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
    await this.access.require(orgId, userId, 'websites.create');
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
        await this.access.require(orgId, userId, 'websites.create', { session, lock: true });
        const limit = await this.lockLimit(orgId, session);
        const previous = await this.db.websites.findOne(key, { session });
        if (previous) {
          return replay(previous);
        }
        if (!(await this.usage(orgId, limit, session)).available) {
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
        };
        await this.db.websites.insertOne(website, { session });
        await this.addDomain(website, hostname, session, now);
        await this.db.websiteEnvironments.insertMany(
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
      if (!duplicateOn(error, indexes.websiteOperation)) {
        throw error;
      }
      const previous = await this.db.websites.findOne(key);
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
      await this.access.require(orgId, userId, 'websites.update', { session, lock: true });
      const website = await this.lockWebsite(orgId, websiteId, session, { active: true, revision });
      if (website.name === name) {
        return;
      }
      await this.db.websites.updateOne({ _id: websiteId, orgId }, { $set: { name } }, { session });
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
      await this.access.require(orgId, userId, 'websites.update', { session, lock: true });
      const website = await this.lockWebsite(orgId, websiteId, session, { active: true, revision });
      const live = await this.liveDomain(orgId, websiteId, session);
      if (live?.hostname === hostname) {
        return;
      }
      if (live?.status === 'verified') {
        throw verifiedRefusal();
      }
      const now = new Date();
      if (live) {
        await this.retireDomain(live, 'domain_changed', session, now);
      }
      await this.addDomain(website, hostname, session, now);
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
    await rateLimit(this.db, 'website-verification:issue', websiteId, 10, 60 * 60_000);
    await this.db.transaction(async (session) => {
      await this.access.require(orgId, userId, 'websites.verify', { session, lock: true });
      await this.lockWebsite(orgId, websiteId, session, { active: true });
      const live = await this.liveDomain(orgId, websiteId, session);
      if (!live) {
        throw domainMissing();
      }
      if (live.status === 'verified') {
        throw verifiedRefusal();
      }
      await this.db.domainVerifications.updateMany(
        { domainId: live._id, state: 'active' },
        { $set: { state: 'superseded' } },
        { session },
      );
      await this.db.domainVerifications.insertOne(newChallenge(live, new Date()), { session });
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
    await this.access.require(orgId, userId, 'websites.verify');
    await rateLimit(this.db, 'website-verification:check', websiteId, 10, 10 * 60_000);
    await rateLimit(this.db, 'website-verification:user', userId, 60, 60 * 60_000);
    const answer = (result: VerificationResult) =>
      this.viewFor(orgId, userId, websiteId).then((website) => ({ result, website }));

    const website = await this.db.websites.findOne({ _id: websiteId, orgId });
    if (!website) {
      throw websiteMissing();
    }
    if (website.status !== 'active') {
      throw archivedRefusal();
    }
    const live = await this.liveDomain(orgId, websiteId);
    if (!live) {
      throw domainMissing();
    }
    if (live.status === 'verified') {
      return answer('verified');
    }
    const challenge = await this.db.domainVerifications.findOne({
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
      this.db.domainVerifications.updateOne(
        { _id: challenge._id, state: 'active' },
        { $set: { lastCheckedAt: new Date(), lastResult: result }, $inc: { checkCount: 1 } },
      );
    if (outcome !== 'match') {
      await note(outcome);
      return answer(outcome);
    }

    try {
      await this.db.transaction(async (session) => {
        await this.access.require(orgId, userId, 'websites.verify', { session, lock: true });
        await this.lockWebsite(orgId, websiteId, session, { active: true });
        const now = new Date();
        const won = await this.db.domainVerifications.findOneAndUpdate(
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
        const verified = await this.db.websiteDomains.updateOne(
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
      if (duplicateOn(error, indexes.verifiedHostname)) {
        await note('claimed_elsewhere');
        return answer('claimed_elsewhere');
      }
      if (error instanceof Settled) {
        return answer(await this.settled(live._id, challenge._id));
      }
      throw error;
    }
  }

  /** What a check reports when a concurrent change decided the challenge first. */
  private async settled(domainId: string, challengeId: string): Promise<VerificationResult> {
    const domain = await this.db.websiteDomains.findOne({ _id: domainId });
    if (domain?.status === 'verified') {
      return 'verified';
    }
    const challenge = await this.db.domainVerifications.findOne({ _id: challengeId });
    if (challenge?.state === 'active' && challenge.expiresAt.getTime() <= Date.now()) {
      return 'expired';
    }
    return 'code_replaced';
  }

  async archive(orgId: string, userId: string, websiteId: string, context: string) {
    await this.db.transaction(async (session) => {
      await this.access.require(orgId, userId, 'websites.lifecycle', { session, lock: true });
      const now = new Date();
      const archived = await this.db.websites.findOneAndUpdate(
        { _id: websiteId, orgId, status: 'active' },
        {
          $set: { status: 'archived', archivedAt: now, archivedBy: userId, updatedAt: now },
          $inc: { revision: 1 },
        },
        { session },
      );
      if (!archived) {
        if (!(await this.db.websites.findOne({ _id: websiteId, orgId }, { session }))) {
          throw websiteMissing();
        }
        return;
      }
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
      await this.access.require(orgId, userId, 'websites.lifecycle', { session, lock: true });
      const limit = await this.lockLimit(orgId, session);
      const website = await this.db.websites.findOne({ _id: websiteId, orgId }, { session });
      if (!website) {
        throw websiteMissing();
      }
      if (website.status === 'active') {
        return;
      }
      if (!(await this.usage(orgId, limit, session)).available) {
        throw limitRefusal(limit);
      }
      await this.db.websites.updateOne(
        { _id: websiteId, orgId, status: 'archived' },
        {
          $set: { status: 'active', updatedAt: new Date() },
          $unset: { archivedAt: '', archivedBy: '' },
          $inc: { revision: 1 },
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
      await this.access.require(orgId, userId, 'websites.lifecycle', { session, lock: true });
      await this.lockWebsite(orgId, websiteId, session);
      const domain = await this.db.websiteDomains.findOne(
        { _id: domainId, orgId, websiteId },
        { session },
      );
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
      await this.retireDomain(domain, 'owner_released', session, new Date());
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

@Controller('organizations/:orgId/websites')
class WebsitesController {
  constructor(
    private readonly websites: WebsitesService,
    private readonly auth: AuthService,
  ) {}

  @Get()
  async list(
    @Req() request: Request,
    @Param('orgId', new Validate(id)) orgId: string,
    @Query(new Validate(websitePageQuery)) query: WebsitePageQuery,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.websites.list(orgId, user._id, query);
  }

  @Post()
  async create(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(createWebsite)) body: z.infer<typeof createWebsite>,
  ) {
    const { user } = await this.auth.requireSession(request);
    const { website, replayed } = await this.websites.create(
      orgId,
      user._id,
      body,
      requestId(response),
    );
    if (replayed) {
      response.status(200);
    }
    return website;
  }

  @Get(':websiteId')
  async get(
    @Req() request: Request,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.websites.get(orgId, user._id, websiteId);
  }

  @Patch(':websiteId')
  async rename(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
    @Body(new Validate(renameWebsite)) body: z.infer<typeof renameWebsite>,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.websites.rename(orgId, user._id, websiteId, body, requestId(response));
  }

  @Put(':websiteId/domain')
  async setDomain(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
    @Body(new Validate(setWebsiteDomain)) body: z.infer<typeof setWebsiteDomain>,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.websites.setDomain(orgId, user._id, websiteId, body, requestId(response));
  }

  @Post(':websiteId/verification')
  async issueCode(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.websites.issueCode(orgId, user._id, websiteId, requestId(response));
  }

  @Post(':websiteId/verification/check')
  async check(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
  ) {
    const { user } = await this.auth.requireSession(request);
    response.status(200);
    return this.websites.check(orgId, user._id, websiteId, requestId(response));
  }

  @Post(':websiteId/archive')
  async archive(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
  ) {
    const { user } = await this.auth.requireSession(request);
    response.status(200);
    return this.websites.archive(orgId, user._id, websiteId, requestId(response));
  }

  @Post(':websiteId/restore')
  async restore(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
  ) {
    const { user } = await this.auth.requireSession(request);
    response.status(200);
    return this.websites.restore(orgId, user._id, websiteId, requestId(response));
  }

  @Post(':websiteId/domains/:domainId/release')
  async release(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
    @Param('domainId', new Validate(id)) domainId: string,
    @Body(new Validate(releaseDomain)) body: z.infer<typeof releaseDomain>,
  ) {
    const { user } = await this.auth.requireSession(request);
    response.status(200);
    return this.websites.release(orgId, user._id, websiteId, domainId, body, requestId(response));
  }
}

@Module({
  imports: [AuthModule, AccessModule, AuditModule],
  controllers: [WebsitesController],
  providers: [WebsitesService, DomainLookup],
  exports: [WebsitesService, DomainLookup],
})
export class WebsitesModule {}
