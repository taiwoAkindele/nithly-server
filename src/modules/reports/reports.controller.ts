import { Controller, Get, Param, Query } from '@nestjs/common';
import {
  attributionReportQuery,
  conversionReportQuery,
  id,
  type AttributionReportQuery,
  type ConversionReportQuery,
} from '@nithly/contracts';
import { Validate } from '../../common/http.js';
import { ForOlderDashboards, olderDashboard } from '../../common/older-dashboards.js';
import type { User } from '../../core/users.repository.js';
import { CurrentUser } from '../auth/index.js';
import { Reports } from './reports.service.js';

@Controller('organizations/:orgId/reports')
export class ReportsController {
  constructor(private readonly reports: Reports) {}

  @Get('conversions')
  async conversions(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Query(new Validate(conversionReportQuery)) query: ConversionReportQuery,
  ) {
    return this.reports.conversions(orgId, user._id, query);
  }

  @Get('attribution')
  @ForOlderDashboards(olderDashboard.attribution)
  async attribution(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Query(new Validate(attributionReportQuery)) query: AttributionReportQuery,
  ) {
    return this.reports.attribution(orgId, user._id, query);
  }
}
