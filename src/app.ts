import 'reflect-metadata';
import { Controller, Get, Module, Res } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR, NestFactory } from '@nestjs/core';
import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import express, { type Response } from 'express';
import helmet from 'helmet';
import { apiBase, formRequestLimitBytes, intakeBodyLimitBytes } from '@nithly/contracts';
import { CommonModule } from './common/common.module.js';
import { ApiException, Errors, originGuard, requestContext, requestLog } from './common/http.js';
import { OlderDashboards } from './common/older-dashboards.js';
import type { Config } from './config/config.js';
import { RuntimeModule } from './config/runtime.module.js';
import { CoreModule } from './core/core.module.js';
import { Database } from './database/database.js';
import { DatabaseModule, DatabaseStartup, type SchemaMode } from './database/database.module.js';
import { AccountModule } from './modules/account/account.module.js';
import { ApiKeysModule } from './modules/api-keys/api-keys.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { PasswordAuthModule } from './modules/auth/password-auth.module.js';
import { SessionGuard } from './modules/auth/session.guard.js';
import { AutomationModule } from './modules/automation/index.js';
import { CampaignsModule } from './modules/campaigns/index.js';
import { ContactsModule } from './modules/contacts/index.js';
import { FormsModule } from './modules/forms/forms.module.js';
import { HostedFormsModule } from './modules/hosted-forms/hosted-forms.module.js';
import { HostedForms, hostedPages } from './modules/hosted-forms/hosted-forms.service.js';
import { recoveryGate } from './modules/hosted-forms/recovery-gate.js';
import { stopPages } from './modules/hosted-forms/stop-page.js';
import { NotificationsModule } from './modules/notifications/notifications.module.js';
import { OrganizationsModule } from './modules/organizations/organizations.module.js';
import { PersonalDataModule } from './modules/personal-data/personal-data.module.js';
import { PrivacyModule } from './modules/privacy/privacy.module.js';
import { ReportsModule } from './modules/reports/reports.module.js';
import { AnalyticsHealth, AnalyticsModule, trackerRoutes } from './modules/analytics/index.js';
import { ResponsesModule } from './modules/responses/responses.module.js';
import { RetentionModule } from './modules/retention/retention.module.js';
import { SubmissionsModule } from './modules/submissions/submissions.module.js';
import { SubmissionService } from './modules/submissions/submissions.service.js';
import { DomainRecoveryModule } from './modules/websites/domain-recovery.module.js';
import { WebsitesModule } from './modules/websites/websites.module.js';
import { JobHealth } from './platform/jobs/job-health.js';
import { JobsModule } from './platform/jobs/jobs.module.js';
import { MailHealth } from './platform/mail/mail-health.js';
import { MailModule } from './platform/mail/mail.module.js';
import {
  EmailHealth,
  type EmailProblem,
  MessagingModule,
  StopLinks,
} from './modules/messaging/index.js';
import {
  dashboardCors,
  onSurface,
  isAnalyticsIngest,
  isEmailReport,
  publicOriginGuard,
  refuseOffSurface,
  routeByHost,
} from './platform/public-host/public-host.js';
import { PublicHostModule } from './platform/public-host/public-host.module.js';
import { Continuity } from './platform/safety/continuity.js';
import { SafetyHealth } from './platform/safety/safety-health.js';
import { SafetyModule } from './platform/safety/safety.module.js';
import { FrameworkLogger, Logger } from './platform/logging/logger.js';
import { Public } from './platform/access/public.decorator.js';

/** Problems with businesses' email that a person should look at, but that don't stop it. */
const notUrgent: ReadonlySet<EmailProblem> = new Set(['nearly_full', 'held', 'unconfirmed']);

@Controller('health')
class Health {
  constructor(
    private readonly database: Database,
    private readonly startup: DatabaseStartup,
    private readonly jobs: JobHealth,
    private readonly email: EmailHealth,
    private readonly mail: MailHealth,
    private readonly safety: SafetyHealth,
    private readonly analytics: AnalyticsHealth,
  ) {}

  /** The process is running. */
  @Public('Infrastructure health checks, on any host.')
  @Get('live')
  live() {
    return { ok: true };
  }

  /** The database answers and its migrations have been applied. */
  @Public('Infrastructure health checks, on any host.')
  @Get('ready')
  async ready() {
    const unavailable = () =>
      new ApiException(503, 'unavailable', 'The database is temporarily unavailable.');
    if (!this.startup.isReady) {
      throw unavailable();
    }
    await this.database.ping().catch(() => {
      throw unavailable();
    });
    return { ok: true };
  }

  /**
   * Whether background work is being done, for a monitor outside: 503 while it is late, stuck or
   * abandoned. A failed job is named but doesn't make the service unhealthy: it needs a person,
   * not a restart. Codes only, no counts or job types. Never use it to restart or stop routing.
   */
  @Public('Infrastructure health checks, on any host.')
  @Get('jobs')
  async work(@Res({ passthrough: true }) response: Response) {
    const problems = await this.jobs.problems().catch(() => ['unknown' as const]);
    const ok = problems.every((problem) => problem === 'failed');
    response.status(ok ? 200 : 503);
    return { ok, problems };
  }

  /**
   * Whether sign-in email gets through, for a monitor outside: 503 while the provider refuses it,
   * its quota is used up, or nothing has been accepted several times in a row. Codes only.
   */
  @Public('Infrastructure health checks, on any host.')
  @Get('account-email')
  async accountEmail(@Res({ passthrough: true }) response: Response) {
    const problems = await this.mail.problems().catch(() => ['unknown' as const]);
    const ok = problems.length === 0;
    response.status(ok ? 200 : 503);
    return { ok, problems };
  }

  /**
   * Whether businesses' emails are going out, for a monitor outside: 503 while they are paused,
   * refused by the provider, over its quota or stuck, or its reports don't arrive. Being nearly
   * full, a held sender and emails nobody could confirm are named without failing. Codes only.
   * Never use it to restart or stop routing.
   */
  @Public('Infrastructure health checks, on any host.')
  @Get('email')
  async customerEmail(@Res({ passthrough: true }) response: Response) {
    const problems = await this.email.problems().catch(() => ['unknown' as const]);
    const ok = problems.every((problem) => problem !== 'unknown' && notUrgent.has(problem));
    response.status(ok ? 200 : 503);
    return { ok, problems };
  }

  /**
   * Whether visits to businesses' websites are taken in, for a monitor outside: 503 while many are
   * left out or refused, or can't be stored. It is about this server and the last 15 minutes, and
   * nothing but reports depends on it. Codes only. Never use it to restart or stop routing.
   */
  @Public('Infrastructure health checks, on any host.')
  @Get('analytics')
  visits(@Res({ passthrough: true }) response: Response) {
    const problems = this.analytics.problems();
    const ok = problems.length === 0;
    response.status(ok ? 200 : 503);
    return { ok, problems };
  }

  /**
   * Whether a restored database is being put right, for a monitor outside: 503 while everything
   * is stopped for it, and while the safety ledger is away or behind: a restore at that time would
   * lose what only the ledger keeps. Codes only. Never use it to restart or stop routing.
   */
  @Public('Infrastructure health checks, on any host.')
  @Get('recovery')
  async recovery(@Res({ passthrough: true }) response: Response) {
    const problems = await this.safety.problems().catch(() => ['unknown' as const]);
    const ok = problems.length === 0;
    response.status(ok ? 200 : 503);
    return { ok, problems };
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
    ApiKeysModule,
    DomainRecoveryModule,
    JobsModule,
    MailModule,
    SubmissionsModule,
    FormsModule,
    HostedFormsModule,
    NotificationsModule,
    ResponsesModule,
    PersonalDataModule,
    ContactsModule,
    CampaignsModule,
    MessagingModule,
    AutomationModule,
    PrivacyModule,
    RetentionModule,
    ReportsModule,
    AnalyticsModule,
    PublicHostModule,
    SafetyModule,
  ],
  controllers: [Health],
  // Every route needs a signed-in user unless it is marked @Public.
  providers: [
    { provide: APP_GUARD, useClass: SessionGuard },
    { provide: APP_INTERCEPTOR, useClass: OlderDashboards },
  ],
})
class AppModule {}

export type AppOptions = {
  /** Where log lines go; standard output by default. Tests capture them here. */
  logger?: Logger;
  /** `migrate` (the default) applies pending migrations at startup. */
  schema?: SchemaMode;
};

/**
 * The API: configuration in, a ready application out. Startup validates nothing further about
 * where it runs. It connects, migrates, then serves; see DatabaseStartup.
 */
export const createApp = async (config: Config, options: AppOptions = {}) => {
  const logger = options.logger ?? new Logger(config.log.level);
  const app = await NestFactory.create<NestExpressApplication>(
    {
      module: AppModule,
      imports: [RuntimeModule.with(config, logger, options.schema ?? 'migrate')],
    },
    new ExpressAdapter(),
    { bodyParser: false, abortOnError: false, logger: new FrameworkLogger(logger) },
  );
  app.disable('x-powered-by');
  app.set('trust proxy', config.http.trustProxy);
  // Express compiles TRUST_PROXY into this function; request IDs from those proxies are kept.
  const trusted = (app.getHttpAdapter().getInstance() as express.Express).get('trust proxy fn') as (
    address: string,
    hop: number,
  ) => boolean;
  app.use(requestContext(trusted));
  app.use(requestLog(logger));
  app.use(routeByHost(config));
  app.use(
    onSurface(
      'dashboard',
      helmet({
        // Strict transport security wherever the browser reaches us over HTTPS.
        strictTransportSecurity: config.surfaces.api.protocol === 'https:',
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
        strictTransportSecurity: config.surfaces.public?.protocol === 'https:',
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
  // The dashboard on another origin (API_ORIGIN) may read the API's responses; nothing else may.
  if (config.surfaces.crossOrigin) {
    app.use(onSurface('dashboard', dashboardCors(config.surfaces.app.origin)));
  }
  app.use(refuseOffSurface);
  app.use(recoveryGate(app.get(Continuity), config));
  app.use(onSurface('dashboard', originGuard(config.surfaces.app.origin)));
  app.use(onSurface('public', publicOriginGuard(config.surfaces.public?.origin)));
  // Form drafts and test submissions can be larger than other dashboard requests; nothing else is.
  const dashboardJson = express.json({ limit: '16kb' });
  const formJson = express.json({ limit: formRequestLimitBytes });
  const formBodies = /^\/api\/v1\/organizations\/[^/]+\/forms\/[^/]+\/(?:draft|test-submissions)$/;
  app.use(
    onSurface('dashboard', (request, response, next) =>
      (formBodies.test(request.path) ? formJson : dashboardJson)(request, response, next),
    ),
  );
  // The tracking script sends plain text, so browsers send no preflight; it is bounded by batch.
  const analyticsText = express.text({ type: () => true, limit: config.analytics.batchBytes });
  app.use(
    onSurface('public', (request, response, next) =>
      isAnalyticsIngest(request) ? analyticsText(request, response, next) : next(),
    ),
  );
  // The email provider signs the exact bytes it sent, so they are kept as they came.
  const reportBytes = express.raw({ type: () => true, limit: '256kb' });
  app.use(
    onSurface('public', (request, response, next) =>
      isEmailReport(request) ? reportBytes(request, response, next) : next(),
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
  app.use(onSurface('public', stopPages(app.get(StopLinks), app.get(HostedForms), config)));
  app.use(onSurface('public', trackerRoutes(config)));
  app.useGlobalFilters(new Errors(logger));
  app.setGlobalPrefix(apiBase.slice(1));
  try {
    await app.init();
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
};
