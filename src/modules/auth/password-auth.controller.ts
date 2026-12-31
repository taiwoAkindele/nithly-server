import { Body, Controller, HttpCode, Post, Req, Res } from '@nestjs/common';
import {
  confirmPasswordReset,
  confirmRegistrationLink,
  passwordSignIn,
  requestPasswordReset,
  requestRegistrationLink,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { Validate } from '../../common/http.js';
import {
  PasswordAuth,
  type Register,
  type ResetConfirmation,
  type ResetRequest,
} from './password-auth.service.js';
import { Public } from '../../platform/access/public.decorator.js';

@Public('Password sign-in, registration and reset happen before there is a session.')
@Controller('auth/password')
export class PasswordController {
  constructor(private readonly auth: PasswordAuth) {}

  @Post('sign-in')
  @HttpCode(200)
  signIn(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(passwordSignIn)) body: z.infer<typeof passwordSignIn>,
  ) {
    return this.auth.signIn(request, response, body);
  }

  @Post('registration')
  @HttpCode(202)
  startRegistration(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(requestRegistrationLink)) body: Register,
  ) {
    return this.auth.requestRegistration(request, response, body);
  }

  @Post('registration/confirm')
  @HttpCode(200)
  confirmRegistration(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(confirmRegistrationLink)) body: z.infer<typeof confirmRegistrationLink>,
  ) {
    return this.auth.confirmRegistration(request, response, body);
  }

  @Post('reset')
  @HttpCode(202)
  startReset(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(requestPasswordReset)) body: ResetRequest,
  ) {
    return this.auth.requestReset(request, response, body);
  }

  @Post('reset/confirm')
  @HttpCode(200)
  confirmReset(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(confirmPasswordReset)) body: ResetConfirmation,
  ) {
    return this.auth.confirmReset(request, response, body);
  }
}
