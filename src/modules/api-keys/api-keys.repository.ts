import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { apiKeyEnvironment } from '@nithly/contracts';
import { Database } from '../../database/database.js';
import { tenant, type Scope } from '../../database/tenant-collection.js';

export type ApiKey = {
  _id: string;
  orgId: string;
  websiteId: string;
  environment: z.infer<typeof apiKeyEnvironment>;
  name: string;
  prefix: string;
  verifier: string;
  createdBy: string;
  createdAt: Date;
  lastUsedAt?: Date;
  revokedAt: Date | null;
  revokedBy?: string;
};

/** Owns api_keys. The secret is never stored. */
@Injectable()
export class ApiKeysRepository {
  constructor(private readonly database: Database) {}

  apiKeys(scope: Scope) {
    return tenant(this.database.collection<ApiKey>('api_keys'), scope);
  }
}
