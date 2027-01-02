import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  changeHiddenPaths,
  id,
  trafficReportQuery,
  websiteAnalyticsSettings,
  type ChangeHiddenPaths,
  type TrafficReportQuery,
  type WebsiteAnalyticsSettings,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import { ApiException, requestId, Validate } from '../../common/http.js';
import { ForOlderDashboards, olderDashboard } from '../../common/older-dashboards.js';
import { type Config, CONFIG } from '../../config/config.js';
import type { User } from '../../core/users.repository.js';
import { Public } from '../../platform/access/public.decorator.js';
import { CurrentUser } from '../auth/index.js';
import { AnalyticsReads } from './analytics-reads.service.js';
import { HiddenPaths } from './hidden-paths.service.js';
import { AnalyticsIngest, type VisitorAnswer } from './ingest.service.js';

/** When the script may ask again. It waits longer each time by itself. */
const retryAfterSeconds = 60;

/**
 * What the tracking script sends, on the public host only. Events are answered with the same empty
 * 204 whatever happened; refusals are counted for the website's owners. Only that a deletion
 * credential was registered may be read by the website it came from, so it isn't sent again.
 *
 * A withdrawal and a deletion are confirmed, with nothing in the answer, to the verified website
 * they came from: the script keeps asking until they are. Both work while analytics is off.
 */
@Public(
  'Analytics ingest from verified websites, on the public host only; it never reads a session.',
)
@Controller('public/analytics')
export class AnalyticsIngestController {
  constructor(
    private readonly ingest: AnalyticsIngest,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  private request(trackingId: string, request: Request) {
    return {
      trackingId,
      origin: request.get('origin'),
      body: request.body as unknown,
      client: request.ip,
      userAgent: request.get('user-agent'),
    };
  }

  /** Only the website the request came from may read whether it was confirmed. */
  private answer(response: Response, { origin, state }: VisitorAnswer) {
    response.setHeader('Cache-Control', 'no-store');
    response.vary('Origin');
    if (origin) {
      response.setHeader('Access-Control-Allow-Origin', origin);
    }
    if (state === 'invalid') {
      throw new ApiException(400, 'bad_request', 'The request couldn’t be read.');
    }
    if (state !== 'confirmed') {
      response.setHeader('Retry-After', String(retryAfterSeconds));
      throw state === 'busy'
        ? new ApiException(429, 'rate_limited', 'Too many requests. Try again later.')
        : new ApiException(503, 'unavailable', 'This isn’t finished yet. Try again later.');
    }
  }

  @Post(':trackingId/events')
  @HttpCode(204)
  async events(
    @Param('trackingId') trackingId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    // The website's page may know that its message arrived, and no more: a browser would otherwise
    // call every message failed, and the script would send it again. Alike for every answer.
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (!this.config.analytics.enabled) {
      throw new ApiException(404, 'not_found', 'This endpoint does not exist.');
    }
    response.setHeader('Cache-Control', 'no-store');
    response.vary('Origin');
    const registeredFor = await this.ingest.accept(this.request(trackingId, request));
    if (registeredFor) {
      response.setHeader('Access-Control-Allow-Origin', registeredFor);
    }
  }

  @Post(':trackingId/withdraw')
  @HttpCode(204)
  async withdraw(
    @Param('trackingId') trackingId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    this.answer(response, await this.ingest.withdraw(this.request(trackingId, request)));
  }

  @Post(':trackingId/forget')
  @HttpCode(204)
  async forget(
    @Param('trackingId') trackingId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    this.answer(response, await this.ingest.forget(this.request(trackingId, request)));
  }
}

@Controller('organizations/:orgId')
export class AnalyticsController {
  constructor(
    private readonly reads: AnalyticsReads,
    private readonly hiddenPaths: HiddenPaths,
  ) {}

  @Get('reports/traffic')
  @ForOlderDashboards(olderDashboard.traffic)
  async traffic(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Query(new Validate(trafficReportQuery)) query: TrafficReportQuery,
  ) {
    return this.reads.traffic(orgId, user._id, query);
  }

  @Get('websites/:websiteId/analytics')
  @ForOlderDashboards(olderDashboard.websiteAnalytics)
  async website(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
  ) {
    return this.reads.websitePanel(orgId, user._id, websiteId);
  }

  @Put('websites/:websiteId/analytics/hidden-paths')
  async changeHiddenPaths(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
    @Body(new Validate(changeHiddenPaths)) body: ChangeHiddenPaths,
  ) {
    return this.hiddenPaths.change(orgId, user._id, websiteId, body, requestId(response));
  }

  @Put('websites/:websiteId/analytics')
  @ForOlderDashboards(olderDashboard.websiteAnalytics)
  async saveWebsite(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
    @Body(new Validate(websiteAnalyticsSettings)) body: WebsiteAnalyticsSettings,
  ) {
    return this.reads.saveWebsiteSettings(orgId, user._id, websiteId, body, requestId(response));
  }
}
