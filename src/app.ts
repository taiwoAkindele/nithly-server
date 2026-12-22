import 'reflect-metadata';
import { Controller, Get, Global, Module, type DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import helmet from 'helmet';
import { apiBase, formRequestLimitBytes, intakeBodyLimitBytes } from '@nithly/contracts';
import { AccountModule } from './account.js';
import { AuthModule } from './auth.js';
import { CONFIG, type Config } from './config.js';
import { Database, DatabaseModule } from './database.js';
import { ApiException, Errors, originGuard, requestContext } from './http.js';
import { OrganizationsModule } from './organizations.js';
import { PasswordAuthModule } from './password-auth.js';
import { DomainRecoveryModule } from './domain-recovery.js';
import { WebsitesModule } from './websites.js';
import { JobsModule } from './jobs.js';
import { SubmissionService, SubmissionsModule } from './submissions.js';
import { FormsModule } from './forms.js';
import { HostedForms, HostedFormsModule, hostedPages } from './hosted-forms.js';
import { NotificationsModule } from './notifications.js';
import { ResponsesModule } from './responses.js';
import { PersonalDataModule } from './personal-data.js';
import { PrivacyModule } from './privacy.js';
import { RetentionModule } from './retention.js';
import {
  onSurface,
  PublicHostModule,
  publicOriginGuard,
  refuseOffSurface,
  routeByHost,
} from './public-host.js';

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
    JobsModule,
    SubmissionsModule,
    FormsModule,
    HostedFormsModule,
    NotificationsModule,
    ResponsesModule,
    PersonalDataModule,
    PrivacyModule,
    RetentionModule,
    PublicHostModule,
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
  app.set('trust proxy', config.TRUST_PROXY);
  app.use(requestContext);
  app.use(routeByHost(config));
  app.use(
    onSurface(
      'dashboard',
      helmet({
        strictTransportSecurity: config.production,
        referrerPolicy: { policy: 'no-referrer' },
      }),
    ),
  );
  // Public pages may be framed by a customer's verified site, so X-Frame-Options (which can't
  // name those sites, and conflicts with CSP frame-ancestors) is off. Every public response
  // forbids framing by default; a form page replaces the policy with its own.
  app.use(
    onSurface(
      'public',
      helmet({
        strictTransportSecurity: config.production,
        referrerPolicy: { policy: 'no-referrer' },
        frameguard: false,
        contentSecurityPolicy: {
          useDefaults: false,
          directives: {
            defaultSrc: ["'none'"],
            baseUri: ["'none'"],
            formAction: ["'none'"],
            frameAncestors: ["'none'"],
          },
        },
      }),
    ),
  );
  app.use(refuseOffSurface);
  app.use(onSurface('dashboard', originGuard(config.appOrigin.origin)));
  app.use(onSurface('public', publicOriginGuard(config.publicOrigin?.origin)));
  // Form drafts and test submissions can be larger than other dashboard requests; nothing else is.
  const dashboardJson = express.json({ limit: '16kb' });
  const formJson = express.json({ limit: formRequestLimitBytes });
  const formBodies = /^\/api\/v1\/organizations\/[^/]+\/forms\/[^/]+\/(?:draft|test-submissions)$/;
  app.use(
    onSurface('dashboard', (request, response, next) =>
      (formBodies.test(request.path) ? formJson : dashboardJson)(request, response, next),
    ),
  );
  // Every published form fits this limit, so a valid response is never refused for its size.
  app.use(onSurface('public', express.json({ limit: intakeBodyLimitBytes })));
  app.use(
    onSurface('public', express.urlencoded({ limit: intakeBodyLimitBytes, extended: false })),
  );
  app.use(
    onSurface('public', hostedPages(app.get(HostedForms), app.get(SubmissionService), config)),
  );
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
