import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  createWebsite,
  id,
  releaseDomain,
  renameWebsite,
  setWebsiteDomain,
  websitePageQuery,
  type WebsitePageQuery,
} from '@nithly/contracts';
import type { Response } from 'express';
import type { z } from 'zod';
import { requestId, Validate } from '../../common/http.js';
import type { User } from '../../core/users.repository.js';
import { CurrentUser, SessionGuard } from '../auth/session.guard.js';
import { WebsitesService } from './websites.service.js';

@UseGuards(SessionGuard)
@Controller('organizations/:orgId/websites')
export class WebsitesController {
  constructor(private readonly websites: WebsitesService) {}

  @Get()
  async list(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Query(new Validate(websitePageQuery)) query: WebsitePageQuery,
  ) {
    return this.websites.list(orgId, user._id, query);
  }

  @Post()
  async create(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(createWebsite)) body: z.infer<typeof createWebsite>,
  ) {
    const { website, replayed } = await this.websites.create(
      orgId,
      user._id,
      body,
      requestId(response),
    );
    if (replayed) {
      response.status(200);
    }
    return website;
  }

  @Get(':websiteId')
  async get(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
  ) {
    return this.websites.get(orgId, user._id, websiteId);
  }

  @Patch(':websiteId')
  async rename(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
    @Body(new Validate(renameWebsite)) body: z.infer<typeof renameWebsite>,
  ) {
    return this.websites.rename(orgId, user._id, websiteId, body, requestId(response));
  }

  @Put(':websiteId/domain')
  async setDomain(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
    @Body(new Validate(setWebsiteDomain)) body: z.infer<typeof setWebsiteDomain>,
  ) {
    return this.websites.setDomain(orgId, user._id, websiteId, body, requestId(response));
  }

  @Post(':websiteId/verification')
  async issueCode(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
  ) {
    return this.websites.issueCode(orgId, user._id, websiteId, requestId(response));
  }

  @Post(':websiteId/verification/check')
  async check(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
  ) {
    response.status(200);
    return this.websites.check(orgId, user._id, websiteId, requestId(response));
  }

  @Post(':websiteId/archive')
  async archive(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
  ) {
    response.status(200);
    return this.websites.archive(orgId, user._id, websiteId, requestId(response));
  }

  @Post(':websiteId/restore')
  async restore(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
  ) {
    response.status(200);
    return this.websites.restore(orgId, user._id, websiteId, requestId(response));
  }

  @Post(':websiteId/domains/:domainId/release')
  async release(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
    @Param('domainId', new Validate(id)) domainId: string,
    @Body(new Validate(releaseDomain)) body: z.infer<typeof releaseDomain>,
  ) {
    response.status(200);
    return this.websites.release(orgId, user._id, websiteId, domainId, body, requestId(response));
  }
}
