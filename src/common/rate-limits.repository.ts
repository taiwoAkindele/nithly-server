import { Injectable } from '@nestjs/common';
import { Database } from '../database/database.js';

export type RateLimit = { _id: string; count: number; expiresAt: Date };

/** Owns `rate_limits`: their documents. Indexes are created by migrations. */
@Injectable()
export class RateLimitsRepository {
  constructor(private readonly database: Database) {}

  get rateLimits() {
    return this.database.collection<RateLimit>('rate_limits');
  }
}
