import { Body, Controller, Get, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import { signIn } from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { Validate } from '../../common/http.js';
import type { User } from '../../core/users.repository.js';
import { AuthService } from './auth.service.js';
import { CurrentSession, CurrentUser, SessionGuard } from './session.guard.js';
import type { Session } from './sessions.repository.js';

@Controller()
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('auth/start')
  @HttpCode(200)
  start(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(signIn)) body: z.infer<typeof signIn>,
  ) {
    return this.auth.start(request, response, body.invite);
  }

  @Get('auth/callback')
  async callback(@Req() request: Request, @Res() response: Response) {
    await this.auth.callback(request, response);
  }

  @UseGuards(SessionGuard)
  @Get('session')
  async session(@CurrentSession() session: Session, @CurrentUser() user: User) {
    return {
      user: { id: user._id, email: user.email },
      expiresAt: session.expiresAt.toISOString(),
      invitationPending: !!session.inviteHash,
    };
  }

  @Post('session/logout')
  @HttpCode(200)
  logout(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    return this.auth.logout(request, response);
  }
}
