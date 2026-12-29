import {
  createParamDecorator,
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ApiException } from '../../common/http.js';
import { countEvent, currentCount } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { surfaceOf } from '../../platform/public-host/public-host.js';
import { ApiKeyRecords, type ApiKeyPrincipal } from './api-key-records.js';

type KeyRequest = Request & { apiKey?: ApiKeyPrincipal };
const windowMs = 10 * 60_000;
const failureAction = 'api-submit:failed-key';
const failureLimit = 30;
const keyLimit = 300;
const authorizationPattern = /^([A-Za-z]+) (nk_(?:(?:live|test)_)?[A-Za-z0-9_-]{43})$/u;

const limited = (response: Response) => {
  const seconds = Math.ceil((windowMs - (Date.now() % windowMs)) / 1000);
  response.setHeader('Retry-After', String(seconds));
  return new ApiException(429, 'rate_limited', 'Too many attempts. Wait and try again.');
};

const unauthorized = () => new ApiException(401, 'unauthorized', 'This API key isn’t valid.');

export const CurrentApiKey = createParamDecorator(
  (_data: unknown, context: ExecutionContext): ApiKeyPrincipal => {
    const key = context.switchToHttp().getRequest<KeyRequest>().apiKey;
    if (!key) {
      throw unauthorized();
    }
    return key;
  },
);

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    private readonly keys: ApiKeyRecords,
    private readonly limits: RateLimitsRepository,
  ) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<KeyRequest>();
    const response = context.switchToHttp().getResponse<Response>();
    if (surfaceOf(response) !== 'public') {
      throw new ApiException(404, 'not_found', 'This endpoint does not exist.');
    }
    if (request.headers.origin !== undefined) {
      throw new ApiException(
        403,
        'browser_not_allowed',
        'API keys are for servers. Do not use them in a web page.',
      );
    }
    const client = request.ip ?? 'unknown';
    const [, scheme, credential] =
      authorizationPattern.exec(request.get('authorization') ?? '') ?? [];
    const secret = scheme?.toLowerCase() === 'bearer' ? credential : undefined;
    let key: ApiKeyPrincipal | null = null;
    if (secret) {
      if ((await currentCount(this.limits, failureAction, client, windowMs)) >= failureLimit) {
        throw limited(response);
      }
      key = await this.keys.authenticate(secret);
    }
    if (!key) {
      const failures = await countEvent(this.limits, failureAction, client, windowMs);
      if (failures === null || failures > failureLimit) {
        throw limited(response);
      }
      throw unauthorized();
    }
    const attempts = await countEvent(this.limits, 'api-submit:key', key.keyId, windowMs);
    if (attempts === null || attempts > keyLimit) {
      throw limited(response);
    }
    request.apiKey = key;
    return true;
  }
}
