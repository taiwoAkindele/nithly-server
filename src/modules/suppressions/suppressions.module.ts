import { Module } from '@nestjs/common';
import { SuppressionsRepository } from './suppressions.repository.js';
import { Suppressions } from './suppressions.service.js';

@Module({ providers: [Suppressions, SuppressionsRepository], exports: [Suppressions] })
export class SuppressionsModule {}
