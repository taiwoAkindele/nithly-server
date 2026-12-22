import { Body, Controller, Get, HttpCode, Param, Post, Put, Res, UseGuards } from '@nestjs/common';
import { id, setFormNotifications, type ReviewResult } from '@nithly/contracts';
import type { Response } from 'express';
import type { z } from 'zod';
import { requestId, Validate } from '../../common/http.js';
import type { User } from '../../core/users.repository.js';
import { CurrentUser, SessionGuard } from '../auth/session.guard.js';
import { SubmissionService } from '../submissions/submissions.service.js';
import { Notifications } from './notifications.service.js';

@UseGuards(SessionGuard)
@Controller('organizations/:orgId/forms/:formId')
export class NotificationsController {
  constructor(
    private readonly notifications: Notifications,
    private readonly submissions: SubmissionService,
  ) {}

  @Get('notifications')
  async get(
    @CurrentUser() user: User,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
  ) {
    return this.notifications.get(orgId, user._id, formId);
  }

  @Put('notifications')
  async set(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Body(new Validate(setFormNotifications)) body: z.infer<typeof setFormNotifications>,
  ) {
    return this.notifications.set(orgId, user._id, formId, body, requestId(response));
  }

  @Post('submissions/:submissionId/spam')
  @HttpCode(200)
  async spam(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Param('submissionId', new Validate(id)) submissionId: string,
  ): Promise<ReviewResult> {
    return this.submissions.review({
      orgId,
      userId: user._id,
      formId,
      submissionId,
      status: 'spam',
      requestId: requestId(response),
    });
  }

  @Post('submissions/:submissionId/not-spam')
  @HttpCode(200)
  async notSpam(
    @CurrentUser() user: User,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('formId', new Validate(id)) formId: string,
    @Param('submissionId', new Validate(id)) submissionId: string,
  ): Promise<ReviewResult> {
    return this.submissions.review({
      orgId,
      userId: user._id,
      formId,
      submissionId,
      status: 'accepted',
      requestId: requestId(response),
    });
  }
}
