import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Database } from '../database/database.js';

export type RateLimit = { _id: string; count: number; expiresAt: Date };

/** Owns `rate_limits`: their documents and indexes. */
@Injectable()
export class RateLimitsRepository implements OnModuleInit {
  constructor(private readonly database: Database) {}

  get rateLimits() {
    return this.database.collection<RateLimit>('rate_limits');
  }

  /**
   * Declares the indexes on startup. Keep each definition exactly as it is: MongoDB refuses a
   * changed definition under the same name, and creates a second index under a new one.
   */
  async onModuleInit() {
    await this.database.connect();
    await Promise.all([this.rateLimits.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })]);
  }
}
