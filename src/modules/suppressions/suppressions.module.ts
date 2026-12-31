import { Module } from '@nestjs/common';
import { SafetyModule } from '../../platform/safety/safety.module.js';
import { SuppressionsRepository } from './suppressions.repository.js';
import { Suppressions } from './suppressions.service.js';

@Module({
  imports: [SafetyModule],
  providers: [Suppressions, SuppressionsRepository],
  exports: [Suppressions],
})
export class SuppressionsModule {}
