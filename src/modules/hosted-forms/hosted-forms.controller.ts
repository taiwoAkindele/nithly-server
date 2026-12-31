import { Body, Controller, HttpCode, Param, Post, Req, Res } from '@nestjs/common';
import { type Request, type Response } from 'express';
import { ApiException } from '../../common/http.js';
import { SubmissionService } from '../submissions/index.js';
import { HostedForms, type JsonSubmission, publicIdPattern } from './hosted-forms.service.js';
import { Public } from '../../platform/access/public.decorator.js';

/** Submissions sent as JSON by a page's own script, on the public host only. */
@Public('Public form intake, on the public host only; it never reads a session.')
@Controller('public/forms')
export class PublicSubmissions {
  constructor(
    private readonly submissions: SubmissionService,
    private readonly hosted: HostedForms,
  ) {}

  @Post(':publicId/submissions')
  @HttpCode(201)
  async submit(
    @Param('publicId') publicId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    if (!publicIdPattern.test(publicId)) {
      throw new ApiException(404, 'not_found', 'Form not found.');
    }
    if (!(await this.hosted.allow('post', request.ip))) {
      throw new ApiException(
        429,
        'rate_limited',
        'Too many attempts. Wait a few minutes and try again.',
      );
    }
    const input: JsonSubmission = typeof body === 'object' && body !== null ? body : {};
    const outcome = await this.submissions.submitPublic({
      channel: input.channel === 'embed' ? 'embed' : 'hosted',
      publicId,
      token: input.token,
      answers: input.answers,
      honeypot: input.honeypot,
      marketingConsent: input.marketingConsent,
      confirmationEmail: input.confirmationEmail,
      client: request.ip,
      session: input.session,
      context: input.context,
    });
    response.setHeader('Cache-Control', 'no-store');
    if (outcome.replayed) {
      response.status(200);
    }
    // Whether it was classed as spam is never said.
    return { received: true };
  }
}
