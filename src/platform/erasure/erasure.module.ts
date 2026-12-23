import { Module } from '@nestjs/common';
import { Erasure } from './erasure.js';

/** One registry, shared by every module that imports this one. */
@Module({ providers: [Erasure], exports: [Erasure] })
export class ErasureModule {}
