import 'reflect-metadata';
import { Controller, Get, Global, Module, type DynamicModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import helmet from 'helmet';
import { apiBase, formRequestLimitBytes, intakeBodyLimitBytes } from '@nithly/contracts';
import { CommonModule } from './common/common.module.js';
import { ApiException, Errors, originGuard, requestContext } from './common/http.js';
import { type Config, CONFIG } from './config/config.js';
import { CoreModule } from './core/core.module.js';
import { Database, DatabaseModule } from './database/database.js';
import { AccountModule } from './modules/account/account.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { PasswordAuthModule } from './modules/auth/password-auth.module.js';
import { FormsModule } from './modules/forms/forms.module.js';
import { HostedFormsModule } from './modules/hosted-forms/hosted-forms.module.js';
import { HostedForms, hostedPages } from './modules/hosted-forms/hosted-forms.service.js';
import { NotificationsModule } from './modules/notifications/notifications.module.js';
import { OrganizationsModule } from './modules/organizations/organizations.module.js';
import { PersonalDataModule } from './modules/personal-data/personal-data.module.js';
import { PrivacyModule } from './modules/privacy/privacy.module.js';
import { ResponsesModule } from './modules/responses/responses.module.js';
import { RetentionModule } from './modules/retention/retention.module.js';
import { SubmissionsModule } from './modules/submissions/submissions.module.js';
import { SubmissionService } from './modules/submissions/submissions.service.js';
import { DomainRecoveryModule } from './modules/websites/domain-recovery.module.js';
import { WebsitesModule } from './modules/websites/websites.module.js';
import { JobsModule } from './platform/jobs/jobs.module.js';
import {
  onSurface,
  publicOriginGuard,
  refuseOffSurface,
  routeByHost,
} from './platform/public-host/public-host.js';
import { PublicHostModule } from './platform/public-host/public-host.module.js';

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
    CoreModule,
    CommonModule,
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
        // Not no-referrer: under that policy browsers send "Origin: null" with the hosted page's own
        // form post, which the origin check must refuse. same-origin keeps the real origin for the
        // page's own requests and still sends nothing to other sites.
        referrerPolicy: { policy: 'same-origin' },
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
