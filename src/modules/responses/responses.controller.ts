import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  exportDownload,
  id,
  responseExportRequest,
  responsePageQuery,
  responseSearch,
  type ResponseFilter,
  type ResponsePageQuery,
} from '@nithly/contracts';
import type { Response } from 'express';
import { z } from 'zod';
import { Validate } from '../../common/http.js';
import type { User } from '../../core/users.repository.js';
import { CurrentUser, SessionGuard } from '../auth/session.guard.js';
import { Responses } from './responses.service.js';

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

/** Downloads by single-use code. The code travels in the body, so no address carries it. */
@UseGuards(SessionGuard)
@Controller('exports')
export class ExportsController {
  constructor(private readonly responses: Responses) {}

  @Post('download')
  @HttpCode(200)
  async download(
    @CurrentUser() user: User,
    @Res() response: Response,
    @Body(new Validate(exportDownload)) body: z.infer<typeof exportDownload>,
  ) {
    await this.responses.download(body.ticket, user._id, response);
  }
}
