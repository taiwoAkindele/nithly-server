import { Body, Controller, Get, HttpCode, Patch, Post, Put, Req, Res } from '@nestjs/common';
import {
  changeAccountPassword,
  confirmEmailVerification,
  setWorkspacePreference,
  updateAccountProfile,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { requestId, Validate } from '../../common/http.js';
import type { User } from '../../core/users.repository.js';
import { CurrentSession, CurrentUser } from '../auth/session.guard.js';
import type { Session } from '../auth/sessions.repository.js';
import { AccountService } from './account.service.js';
import { EmailVerification } from './email-verification.service.js';

@Controller('account')
export class AccountController {
  constructor(
    private readonly account: AccountService,
    private readonly verification: EmailVerification,
  ) {}

  @Post('email-verification')
  @HttpCode(202)
  requestVerification(
    @CurrentUser() user: User,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.verification.request(user, request.ip, requestId(response));
  }

  @Post('email-verification/confirm')
  @HttpCode(200)
  confirmVerification(
    @CurrentUser() user: User,
    @CurrentSession() current: Session,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(confirmEmailVerification)) body: z.infer<typeof confirmEmailVerification>,
  ) {
    return this.verification.confirm(user, current, body.token, request.ip, requestId(response));
  }

  @Get('profile')
  getProfile(@CurrentUser() user: User) {
    return this.account.getProfile(user);
  }

  @Patch('profile')
  updateProfile(
    @CurrentUser() user: User,
    @Body(new Validate(updateAccountProfile)) body: z.infer<typeof updateAccountProfile>,
  ) {
    return this.account.updateProfile(user, body);
  }

  @Get('workspace-preference')
  getWorkspacePreference(@CurrentUser() user: User) {
    return this.account.getWorkspacePreference(user);
  }

  @Put('workspace-preference')
  setWorkspacePreference(
    @CurrentUser() user: User,
    @Body(new Validate(setWorkspacePreference)) body: z.infer<typeof setWorkspacePreference>,
  ) {
    return this.account.setWorkspacePreference(user, body);
  }

  @Post('password')
  @HttpCode(200)
  changePassword(
    @CurrentUser() user: User,
    @CurrentSession() current: Session,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(changeAccountPassword)) body: z.infer<typeof changeAccountPassword>,
  ) {
    return this.account.changePassword({ user, current }, request, response, body);
  }
}
