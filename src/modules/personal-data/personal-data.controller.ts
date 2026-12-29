import { Body, Controller, Delete, HttpCode, Param, Patch, Post, Res } from '@nestjs/common';
import { correctAnswer, deletePersonalData, id, personalDataQuery } from '@nithly/contracts';
import type { Response } from 'express';
import type { z } from 'zod';
import { requestId, Validate } from '../../common/http.js';
import { ForOlderDashboards, olderDashboard } from '../../common/older-dashboards.js';
import type { User } from '../../core/users.repository.js';
import { CurrentUser } from '../auth/index.js';
import { PersonalData } from './personal-data.service.js';

@Controller('organizations/:orgId/personal-data')
export class PersonalDataController {
  constructor(private readonly personalData: PersonalData) {}

  @ForOlderDashboards(olderDashboard.personalData)
  @Post('search')
  @HttpCode(200)
  async search(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(personalDataQuery)) body: z.infer<typeof personalDataQuery>,
  ) {
    return this.personalData.search(orgId, user._id, body.email);
  }

  @Post('exports')
  async createExport(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(personalDataQuery)) body: z.infer<typeof personalDataQuery>,
  ) {
    return this.personalData.createExport(orgId, user._id, body.email);
  }

  @ForOlderDashboards(olderDashboard.personalDataDeleted)
  @Post('delete')
  @HttpCode(200)
  async deleteAll(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(deletePersonalData)) body: z.infer<typeof deletePersonalData>,
  ) {
    return this.personalData.deleteAll(orgId, user._id, body, requestId(response));
  }

  @Post('withdraw-consent')
  @HttpCode(200)
  async withdrawAll(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(personalDataQuery)) body: z.infer<typeof personalDataQuery>,
  ) {
    return this.personalData.withdrawAll(orgId, user._id, body.email, requestId(response));
  }
}

@Controller('organizations/:orgId/forms/:formId/submissions/:submissionId')
export class ResponseChangesController {
  constructor(private readonly personalData: PersonalData) {}

  @Patch('answers')
  async correct(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Param('submissionId', new Validate(id)) submissionId: string,
    @Body(new Validate(correctAnswer)) body: z.infer<typeof correctAnswer>,
  ) {
    return this.personalData.correct(
      orgId,
      user._id,
      formId,
      submissionId,
      body,
      requestId(response),
    );
  }

  @Post('restrict')
  @HttpCode(200)
  async restrict(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Param('submissionId', new Validate(id)) submissionId: string,
  ) {
    return this.personalData.restrict(
      orgId,
      user._id,
      formId,
      submissionId,
      true,
      requestId(response),
    );
  }

  @Post('unrestrict')
  @HttpCode(200)
  async unrestrict(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Param('submissionId', new Validate(id)) submissionId: string,
  ) {
    return this.personalData.restrict(
      orgId,
      user._id,
      formId,
      submissionId,
      false,
      requestId(response),
    );
  }

  @Post('withdraw-consent')
  @HttpCode(200)
  async withdrawConsent(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Param('submissionId', new Validate(id)) submissionId: string,
  ) {
    return this.personalData.withdrawConsent(
      orgId,
      user._id,
      formId,
      submissionId,
      requestId(response),
    );
  }

  @Delete()
  async deleteOne(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Param('submissionId', new Validate(id)) submissionId: string,
  ) {
    return this.personalData.deleteOne(orgId, user._id, formId, submissionId, requestId(response));
  }
}
