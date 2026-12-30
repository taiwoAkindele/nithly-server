import { Body, Controller, HttpCode, Post, Req, Res } from '@nestjs/common';
import { answerReplyAddress, readReplyAddress } from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { ApiException, requestId, Validate } from '../../common/http.js';
import { rateLimit } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { Public } from '../../platform/access/public.decorator.js';
import { ProviderReports } from './provider-reports.js';
import { ReplyAddresses } from './reply-addresses.js';

/** The email provider's reports, on the public host. The path is allowed by publicOriginGuard. */
@Public('Reports from the email provider, proven by its signature; it never reads a session.')
@Controller('public/email-events')
export class ProviderReportsController {
  constructor(private readonly reports: ProviderReports) {}

  @Post('resend')
  @HttpCode(200)
  async receive(@Req() request: Request) {
    if (!this.reports.enabled) {
      throw new ApiException(404, 'not_found', 'This endpoint does not exist.');
    }
    const body: unknown = request.body;
    const outcome = await this.reports.receive(
      {
        id: request.get('svix-id'),
        timestamp: request.get('svix-timestamp'),
        signature: request.get('svix-signature'),
      },
      Buffer.isBuffer(body) ? body : Buffer.alloc(0),
    );
    if (outcome === 'refused') {
      throw new ApiException(400, 'bad_request', 'The signature isn’t valid.');
    }
    return { received: true };
  }
}

const tries = { limit: 30, everyMs: 10 * 60_000 };

/** The page a reply address's link opens. Whoever reads the address needn't have an account. */
@Public('Whoever reads a reply address answers by email link, proven by its token.')
@Controller('reply-address')
export class ReplyAddressController {
  constructor(
    private readonly replies: ReplyAddresses,
    private readonly limits: RateLimitsRepository,
  ) {}

  private limit(request: Request) {
    return rateLimit(
      this.limits,
      'reply-address:ip',
      request.ip ?? 'unknown',
      tries.limit,
      tries.everyMs,
    );
  }

  /** Posted, so the token is never part of a web address the server or a proxy logs. */
  @Post('read')
  @HttpCode(200)
  async read(
    @Req() request: Request,
    @Body(new Validate(readReplyAddress)) { token }: z.infer<typeof readReplyAddress>,
  ) {
    await this.limit(request);
    return this.replies.request(token);
  }

  @Post('answer')
  @HttpCode(200)
  async answer(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(answerReplyAddress)) body: z.infer<typeof answerReplyAddress>,
  ) {
    await this.limit(request);
    await this.replies.answer(body.token, body.answer, requestId(response));
    return { ok: true };
  }
}
