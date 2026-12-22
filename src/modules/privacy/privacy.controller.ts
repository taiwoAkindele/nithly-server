import { Body, Controller, Get, Param, Put, Res, UseGuards } from '@nestjs/common';
import {
  id,
  saveAgreementDecision,
  savePrivacyDetails,
  savePrivacyRetention,
} from '@nithly/contracts';
import type { Response } from 'express';
import type { z } from 'zod';
import { requestId, Validate } from '../../common/http.js';
import type { User } from '../../core/users.repository.js';
import { CurrentUser, SessionGuard } from '../auth/session.guard.js';
import { Privacy } from './privacy.service.js';

@UseGuards(SessionGuard)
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

  @Put('agreements')
  async decideAgreements(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(saveAgreementDecision)) body: z.infer<typeof saveAgreementDecision>,
  ) {
    return this.privacy.decideAgreements(orgId, user._id, body, requestId(response));
  }
}
