import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Req,
  Res,
} from '@nestjs/common';
import { contactExportRequest, id, type ImportOptions, importOptions } from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { Validate } from '../../common/http.js';
import type { User } from '../../core/users.repository.js';
import { CurrentUser } from '../auth/index.js';
import { ContactExports } from './contact-exports.js';
import { ContactImports } from './contact-imports.js';

@Controller('organizations/:orgId/contact-exports')
export class ContactExportsController {
  constructor(private readonly exports: ContactExports) {}

  @Post()
  async create(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(contactExportRequest)) body: z.infer<typeof contactExportRequest>,
  ) {
    return this.exports.create(orgId, user._id, body);
  }
}

@Controller('organizations/:orgId/contact-imports')
export class ContactImportsController {
  constructor(private readonly imports: ContactImports) {}

  /** The body is the file itself, as `text/csv`. */
  @Post()
  async upload(
    @CurrentUser() user: User,
    @Req() request: Request,
    @Param('orgId', new Validate(id)) orgId: string,
  ) {
    return this.imports.upload(orgId, user._id, request);
  }

  @Get()
  async list(@CurrentUser() user: User, @Param('orgId', new Validate(id)) orgId: string) {
    return this.imports.list(orgId, user._id);
  }

  @Get(':importId')
  async get(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('importId', new Validate(id)) importId: string,
  ) {
    return this.imports.get(orgId, user._id, importId);
  }

  @Put(':importId/options')
  async check(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('importId', new Validate(id)) importId: string,
    @Body(new Validate(importOptions)) body: ImportOptions,
  ) {
    return this.imports.check(orgId, user._id, importId, body);
  }

  @Post(':importId/start')
  @HttpCode(200)
  async start(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('importId', new Validate(id)) importId: string,
  ) {
    return this.imports.start(orgId, user._id, importId);
  }

  @Get(':importId/skipped')
  async skipped(
    @CurrentUser() user: User,
    @Res() response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('importId', new Validate(id)) importId: string,
  ) {
    await this.imports.skipped(orgId, user._id, importId, response);
  }

  @Delete(':importId')
  async discard(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('importId', new Validate(id)) importId: string,
  ) {
    return this.imports.discard(orgId, user._id, importId);
  }
}
