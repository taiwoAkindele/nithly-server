import { Body, Controller, Get, Header, HttpCode, Param, Post, Res } from '@nestjs/common';
import { createApiKey, id } from '@nithly/contracts';
import type { Response } from 'express';
import type { z } from 'zod';
import { requestId, Validate } from '../../common/http.js';
import type { User } from '../../core/users.repository.js';
import { CurrentUser } from '../auth/index.js';
import { ApiKeysService } from './api-keys.service.js';

@Controller('organizations/:orgId/websites/:websiteId/api-keys')
export class ApiKeysController {
  constructor(private readonly keys: ApiKeysService) {}

  @Get()
  list(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
  ) {
    return this.keys.list(orgId, user._id, websiteId);
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  create(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
    @Body(new Validate(createApiKey)) body: z.infer<typeof createApiKey>,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.keys.create(orgId, user._id, websiteId, body, requestId(response));
  }

  @Post(':keyId/revoke')
  @HttpCode(200)
  revoke(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('websiteId', new Validate(id)) websiteId: string,
    @Param('keyId', new Validate(id)) keyId: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.keys.revoke(orgId, user._id, websiteId, keyId, requestId(response));
  }
}
