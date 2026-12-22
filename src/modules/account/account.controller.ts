import {
  Body,
  Controller,
  Get,
  HttpCode,
  Patch,
  Post,
  Put,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  changeAccountPassword,
  setWorkspacePreference,
  updateAccountProfile,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { Validate } from '../../common/http.js';
import type { User } from '../../core/users.repository.js';
import { CurrentSession, CurrentUser, SessionGuard } from '../auth/session.guard.js';
import type { Session } from '../auth/sessions.repository.js';
import { AccountService } from './account.service.js';

@UseGuards(SessionGuard)
@Controller('account')
export class AccountController {
  constructor(private readonly account: AccountService) {}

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
