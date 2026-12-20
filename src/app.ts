import 'reflect-metadata';
import { Controller, Get, Global, Module, type DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import helmet from 'helmet';
import { apiBase } from '@nithly/contracts';
import { AccountModule } from './account.js';
import { AuthModule } from './auth.js';
import { CONFIG, type Config } from './config.js';
import { Database, DatabaseModule } from './database.js';
import { ApiException, Errors, originGuard, requestContext } from './http.js';
import { OrganizationsModule } from './organizations.js';
import { PasswordAuthModule } from './password-auth.js';
import { DomainRecoveryModule } from './domain-recovery.js';
import { WebsitesModule } from './websites.js';

@Global()
@Module({})
class Configuration {
  static load(config: Config): DynamicModule {
    return {
      module: Configuration,
      providers: [{ provide: CONFIG, useValue: config }],
      exports: [CONFIG],
    };
  }
}

@Controller('health')
class Health {
  constructor(private readonly database: Database) {}

  @Get('live')
  live() {
    return { ok: true };
  }

  @Get('ready')
  async ready() {
    await this.database.ping().catch(() => {
      throw new ApiException(503, 'unavailable', 'The database is temporarily unavailable.');
    });
    return { ok: true };
  }
}

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    AccountModule,
    OrganizationsModule,
    PasswordAuthModule,
    WebsitesModule,
    DomainRecoveryModule,
  ],
  controllers: [Health],
})
class AppModule {}

export const createApp = async (config: Config) => {
  const app = await NestFactory.create<NestExpressApplication>(
    { module: AppModule, imports: [Configuration.load(config)] },
    new ExpressAdapter(),
    {
      bodyParser: false,
      abortOnError: false,
      logger: config.NODE_ENV === 'test' ? false : ['error', 'warn', 'log'],
    },
  );
  app.disable('x-powered-by');
  app.use(requestContext);
  app.use(
    helmet({
      strictTransportSecurity: config.production,
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );
  app.use(originGuard(config.appOrigin.origin));
  app.use(express.json({ limit: '16kb' }));
  app.useGlobalFilters(new Errors());
  app.setGlobalPrefix(apiBase.slice(1));
  try {
    await app.init();
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
};
