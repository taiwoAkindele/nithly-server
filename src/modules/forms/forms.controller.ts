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
  createForm,
  formPageQuery,
  id,
  publishForm,
  renameForm,
  saveFormDraft,
  testSubmission,
  type FormPageQuery,
} from '@nithly/contracts';
import type { Response } from 'express';
import type { z } from 'zod';
import { requestId, Validate } from '../../common/http.js';
import type { User } from '../../core/users.repository.js';
import { CurrentUser, SessionGuard } from '../auth/session.guard.js';
import { FormsService } from './forms.service.js';

@UseGuards(SessionGuard)
@Controller('organizations/:orgId/forms')
export class FormsController {
  constructor(private readonly forms: FormsService) {}

  @Get()
  async list(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Query(new Validate(formPageQuery)) query: FormPageQuery,
  ) {
    return this.forms.list(orgId, user._id, query);
  }

  @Post()
  async create(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(createForm)) body: z.infer<typeof createForm>,
  ) {
    const { form, replayed } = await this.forms.create(orgId, user._id, body, requestId(response));
    if (replayed) {
      response.status(200);
    }
    return form;
  }

  @Get(':formId')
  async get(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
  ) {
    return this.forms.get(orgId, user._id, formId);
  }

  @Patch(':formId')
  async rename(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Body(new Validate(renameForm)) body: z.infer<typeof renameForm>,
  ) {
    return this.forms.rename(orgId, user._id, formId, body, requestId(response));
  }

  @Put(':formId/draft')
  async saveDraft(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Body(new Validate(saveFormDraft)) body: z.infer<typeof saveFormDraft>,
  ) {
    return this.forms.saveDraft(orgId, user._id, formId, body);
  }

  @Post(':formId/publish')
  async publish(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Body(new Validate(publishForm)) body: z.infer<typeof publishForm>,
  ) {
    response.status(200);
    return this.forms.publish(orgId, user._id, formId, body, requestId(response));
  }

  @Post(':formId/close')
  async close(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
  ) {
    response.status(200);
    return this.forms.close(orgId, user._id, formId, requestId(response));
  }

  @Post(':formId/reopen')
  async reopen(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
  ) {
    response.status(200);
    return this.forms.reopen(orgId, user._id, formId, requestId(response));
  }

  @Post(':formId/archive')
  async archive(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
  ) {
    response.status(200);
    return this.forms.archive(orgId, user._id, formId, requestId(response));
  }

  @Post(':formId/restore')
  async restore(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
  ) {
    response.status(200);
    return this.forms.restore(orgId, user._id, formId, requestId(response));
  }

  @Post(':formId/test-submissions')
  async test(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Body(new Validate(testSubmission)) body: z.infer<typeof testSubmission>,
  ) {
    const result = await this.forms.test(orgId, user._id, formId, body);
    response.status(result.replayed ? 200 : 201);
    return result;
  }
}
