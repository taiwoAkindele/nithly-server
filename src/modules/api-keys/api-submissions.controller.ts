import { Body, Controller, Headers, Param, Post, Res, UseGuards } from '@nestjs/common';
import { apiSubmission, idempotencyKey } from '@nithly/contracts';
import type { Response } from 'express';
import type { z } from 'zod';
import { ApiException, Validate } from '../../common/http.js';
import { Public } from '../../platform/access/public.decorator.js';
import { apiSubmissionRoute } from '../../platform/public-host/public-host.js';
import { SubmissionService } from '../submissions/index.js';
import { ApiKeyGuard, CurrentApiKey } from './api-key.guard.js';
import type { ApiKeyPrincipal } from './api-key-records.js';

@Controller(apiSubmissionRoute)
export class ApiSubmissionsController {
  constructor(private readonly submissions: SubmissionService) {}

  @Post(':publicId/submissions')
  @Public('Server-to-server intake with an API key, on the public host only.')
  @UseGuards(ApiKeyGuard)
  async submit(
    @CurrentApiKey() key: ApiKeyPrincipal,
    @Param('publicId') publicId: string,
    @Headers('idempotency-key') header: string | undefined,
    @Body() raw: unknown,
    @Res() response: Response,
  ) {
    const attempt = idempotencyKey.safeParse(header);
    if (!attempt.success) {
      throw new ApiException(422, 'validation_failed', 'Supply a valid Idempotency-Key header.');
    }
    if (
      raw &&
      typeof raw === 'object' &&
      'answers' in raw &&
      raw.answers &&
      typeof raw.answers === 'object' &&
      Object.hasOwn(raw.answers, '__proto__')
    ) {
      // Zod omits this property from parsed records. Reject it as an unknown key first.
      throw new ApiException(422, 'unknown_fields', 'The request contains an unknown form field.');
    }
    const body: z.infer<typeof apiSubmission> = new Validate(apiSubmission).transform(raw);
    const outcome = await this.submissions.submitApi(key, publicId, attempt.data, body);
    if (outcome.replayed) {
      response.setHeader('Idempotent-Replayed', 'true');
    }
    // Attribution never fails a submission; this tells the developer theirs was dropped.
    if (outcome.attributionIgnored) {
      response.setHeader('Nithly-Attribution', 'ignored');
    }
    response
      .status(outcome.replayed ? 200 : 201)
      .json({ id: outcome.submissionId, received: true });
  }
}
