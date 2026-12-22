import { Global, Module } from '@nestjs/common';
import { RateLimitsRepository } from './rate-limits.repository.js';

/** Shared request plumbing with state: the rate-limit counters. */
@Global()
@Module({ providers: [RateLimitsRepository], exports: [RateLimitsRepository] })
export class CommonModule {}
