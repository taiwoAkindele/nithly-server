import { Body, Controller, Get, Param, Put, Res } from '@nestjs/common';
import {
  id,
  saveAnalyticsRetention,
  savePrivacyDetails,
  savePrivacyRetention,
} from '@nithly/contracts';
import type { Response } from 'express';
import type { z } from 'zod';
import { requestId, Validate } from '../../common/http.js';
import type { User } from '../../core/users.repository.js';
import { CurrentUser } from '../auth/index.js';
import { Privacy } from './privacy.service.js';

@Controller('organizations/:orgId/privacy')
export class PrivacyController {
  constructor(private readonly privacy: Privacy) {}

  @Get()
  async get(@CurrentUser() user: User, @Param('orgId', new Validate(id)) orgId: string) {
    return this.privacy.get(orgId, user._id);
  }

  @Put('details')
  async saveDetails(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(savePrivacyDetails)) body: z.infer<typeof savePrivacyDetails>,
  ) {
    return this.privacy.saveDetails(orgId, user._id, body, requestId(response));
  }

  @Put('retention')
  async saveRetention(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(savePrivacyRetention)) body: z.infer<typeof savePrivacyRetention>,
  ) {
    return this.privacy.saveRetention(orgId, user._id, body, requestId(response));
  }

  @Put('analytics-retention')
  async saveAnalyticsRetention(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(saveAnalyticsRetention)) body: z.infer<typeof saveAnalyticsRetention>,
  ) {
    return this.privacy.saveAnalyticsRetention(orgId, user._id, body, requestId(response));
  }
}
