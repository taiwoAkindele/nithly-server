import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { apiKeyView, createApiKey } from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import type { z } from 'zod';
import { ApiException } from '../../common/http.js';
import { UsersRepository } from '../../core/users.repository.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database } from '../../database/database.js';
import { AccessService } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { token, tokenHash } from '../../platform/crypto/tokens.js';
import { WebsiteCatalog } from '../websites/index.js';
import { activeKey, ApiKeyRecords } from './api-key-records.js';
import { ApiKeysRepository, type ApiKey } from './api-keys.repository.js';

const keyLimit = 25;
const websiteMissing = () => new ApiException(404, 'not_found', 'Website not found.');
const keyMissing = () => new ApiException(404, 'not_found', 'API key not found.');
type Creator = NonNullable<z.infer<typeof apiKeyView>['createdBy']>;

@Injectable()
export class ApiKeysService {
  constructor(
    private readonly keys: ApiKeysRepository,
    private readonly records: ApiKeyRecords,
    private readonly websites: WebsiteCatalog,
    private readonly access: AccessService,
    private readonly users: UsersRepository,
    private readonly workspaces: WorkspacesRepository,
    private readonly db: Database,
  ) {}

  async list(orgId: string, userId: string, websiteId: string) {
    const scope = await this.access.require(orgId, userId, 'integrations.manage');
    if (!(await this.websites.find(scope, websiteId))) {
      throw websiteMissing();
    }

    const keys = this.keys.apiKeys(scope);
    const [active, revoked] = await Promise.all([
      keys
        .find({ websiteId, ...activeKey })
        .sort({ createdAt: -1, _id: -1 })
        .limit(keyLimit)
        .toArray(),
      keys
        .find({ websiteId, revokedAt: { $type: 'date' } })
        .sort({ revokedAt: -1, createdAt: -1, _id: -1 })
        .limit(10)
        .toArray(),
    ]);
    const creators = await this.creators(scope, [...active, ...revoked]);
    return {
      active: active.map((key) => this.view(key, creators)),
      revoked: revoked.map((key) => this.view(key, creators)),
    };
  }

  async create(
    orgId: string,
    userId: string,
    websiteId: string,
    input: z.infer<typeof createApiKey>,
    requestId: string,
  ) {
    // Dashboards from before test mode was retired can still ask for a test key.
    if (input.environment === 'development') {
      throw new ApiException(
        422,
        'validation_failed',
        'Test keys are no longer available. Reload Nithly and create a key.',
        { environment: 'Test keys are no longer available.' },
      );
    }
    const secret = (input.environment ? 'nk_live_' : 'nk_') + token();
    const key = {
      _id: randomUUID(),
      orgId,
      websiteId,
      environment: 'production' as const,
      name: input.name,
      prefix: secret.slice(0, 12),
      verifier: tokenHash(secret),
      createdBy: userId,
      createdAt: new Date(),
      revokedAt: null,
    };
    return this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'integrations.manage', {
        session,
        lock: true,
      });
      if (!(await this.websites.lockForApiKeyCreation(scope, websiteId, session))) {
        throw websiteMissing();
      }
      const keys = this.keys.apiKeys(scope);
      const count = await keys.countDocuments(
        { websiteId, ...activeKey },
        { session, limit: keyLimit },
      );
      if (count >= keyLimit) {
        throw new ApiException(
          409,
          'key_limit',
          'This website has 25 keys. Revoke one to create another.',
        );
      }
      await keys.insertOne(key, { session });
      await this.records.record(session, key, userId, requestId, 'api_key.created');
      return { key: this.view(key, await this.creators(scope, [key], session)), secret };
    });
  }

  async revoke(orgId: string, userId: string, websiteId: string, keyId: string, requestId: string) {
    return this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'integrations.manage', {
        session,
        lock: true,
      });
      if (!(await this.websites.find(scope, websiteId, session))) {
        throw websiteMissing();
      }
      const keys = this.keys.apiKeys(scope);
      const filter = { _id: keyId, websiteId };
      const revoked = await keys.findOneAndUpdate(
        { ...filter, ...activeKey },
        { $set: { revokedAt: new Date(), revokedBy: userId } },
        { session, returnDocument: 'after' },
      );
      const key = revoked ?? (await keys.findOne(filter, { session }));
      if (!key) {
        throw keyMissing();
      }
      if (revoked) {
        await this.records.record(session, key, userId, requestId, 'api_key.revoked');
      }
      return this.view(key, await this.creators(scope, [key], session));
    });
  }

  private async creators(
    scope: WorkspaceScope,
    keys: readonly ApiKey[],
    session?: ClientSession,
  ): Promise<Map<string, Creator>> {
    const ids = [...new Set(keys.map((key) => key.createdBy))];
    if (!ids.length) {
      return new Map();
    }
    const options = session ? { session } : {};
    const members = await this.workspaces
      .memberships(scope)
      .find({ userId: { $in: ids } }, { ...options, projection: { userId: 1 } })
      .toArray();
    const users = await this.users.users
      .find(
        { _id: { $in: members.map(({ userId }) => userId) } },
        { ...options, projection: { firstName: 1, lastName: 1 } },
      )
      .toArray();
    return new Map(
      users.map((person) => [
        person._id,
        {
          id: person._id,
          name: [person.firstName, person.lastName].filter(Boolean).join(' ').trim() || null,
        },
      ]),
    );
  }

  private view(key: ApiKey, creators: ReadonlyMap<string, Creator>): z.infer<typeof apiKeyView> {
    return {
      id: key._id,
      name: key.name,
      prefix: key.prefix,
      environment: key.environment,
      createdAt: key.createdAt.toISOString(),
      createdBy: creators.get(key.createdBy) ?? null,
      lastUsedAt: key.lastUsedAt?.toISOString() ?? null,
      revokedAt: key.revokedAt?.toISOString() ?? null,
    };
  }
}
