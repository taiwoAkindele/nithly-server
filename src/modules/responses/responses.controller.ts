import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  id,
  responseExportRequest,
  responsePageQuery,
  responseSearch,
  type ResponseFilter,
  type ResponsePageQuery,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Validate } from '../../common/http.js';
import type { User } from '../../core/users.repository.js';
import { AuthService } from '../auth/auth.service.js';
import { CurrentUser, SessionGuard } from '../auth/session.guard.js';
import { downloadMissing, isPrefetch, Responses, ticketParam } from './responses.service.js';

@UseGuards(SessionGuard)
@Controller('organizations/:orgId/forms/:formId/submissions')
export class ResponsesController {
  constructor(private readonly responses: Responses) {}

  @Get()
  async list(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Query(new Validate(responsePageQuery)) query: ResponsePageQuery,
  ) {
    return this.responses.list(orgId, user._id, formId, query);
  }

  @Post('search')
  @HttpCode(200)
  async search(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Body(new Validate(responseSearch)) body: z.infer<typeof responseSearch>,
  ) {
    return this.responses.search(orgId, user._id, formId, body);
  }

  @Post('exports')
  async createExport(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Body(new Validate(responseExportRequest)) body: ResponseFilter,
  ) {
    return this.responses.createExport(orgId, user._id, formId, body);
  }

  @Get(':submissionId')
  async detail(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Param('submissionId', new Validate(id)) submissionId: string,
  ) {
    return this.responses.detail(orgId, user._id, formId, submissionId);
  }
}

@Controller('exports')
export class ExportsController {
  constructor(
    private readonly responses: Responses,
    private readonly auth: AuthService,
  ) {}

  @Get(':ticket')
  async download(
    @Req() request: Request,
    @Res() response: Response,
    @Param('ticket', new Validate(ticketParam)) ticket: string,
  ) {
    if (isPrefetch(request)) {
      throw downloadMissing();
    }
    const { user } = await this.auth.requireSession(request);
    await this.responses.download(ticket, user._id, response);
  }
}
