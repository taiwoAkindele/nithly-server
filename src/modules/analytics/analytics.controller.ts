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
  id,
  trafficReportQuery,
  websiteAnalyticsSettings,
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
import { AnalyticsIngest } from './ingest.service.js';

/**
 * What the tracking script sends, on the public host only. Each answer is the same empty 204
 * whatever happened, so a sender learns nothing; refusals are counted for the website's owners.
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
    if (!this.config.analytics.enabled) {
      throw new ApiException(404, 'not_found', 'This endpoint does not exist.');
    }
    return {
      trackingId,
      origin: request.get('origin'),
      body: request.body as unknown,
      client: request.ip,
      userAgent: request.get('user-agent'),
    };
  }

  @Post(':trackingId/events')
  @HttpCode(204)
  async events(
    @Param('trackingId') trackingId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    await this.ingest.accept(this.request(trackingId, request));
  }

  @Post(':trackingId/forget')
  @HttpCode(204)
  async forget(
    @Param('trackingId') trackingId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    await this.ingest.forget(this.request(trackingId, request));
  }
}

@Controller('organizations/:orgId')
export class AnalyticsController {
  constructor(private readonly reads: AnalyticsReads) {}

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
  async website(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
  ) {
    return this.reads.websitePanel(orgId, user._id, websiteId);
  }

  @Put('websites/:websiteId/analytics')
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
