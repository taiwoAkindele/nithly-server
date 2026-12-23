import { type DynamicModule, Global, Module } from '@nestjs/common';
import { SCHEMA_MODE, type SchemaMode } from '../database/database.module.js';
import { Logger } from '../platform/logging/logger.js';
import { type Config, CONFIG } from './config.js';

/** What a process starts with: its validated configuration, its logger and its schema mode. */
@Global()
@Module({})
export class RuntimeModule {
  static with(config: Config, logger: Logger, schema: SchemaMode): DynamicModule {
    return {
      module: RuntimeModule,
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: Logger, useValue: logger },
        { provide: SCHEMA_MODE, useValue: schema },
      ],
      exports: [CONFIG, Logger, SCHEMA_MODE],
    };
  }
}
