import { randomUUID } from 'node:crypto';
import {
  Catch,
  HttpException,
  Injectable,
  type ArgumentsHost,
  type ExceptionFilter,
  type PipeTransform,
} from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import type { ApiError } from '@nithly/contracts';
import { z } from 'zod';

export class ApiException extends HttpException {
  constructor(
    status: number,
    code: ApiError['code'],
    message: string,
    fields?: ApiError['fields'],
  ) {
    super({ code, message, ...(fields ? { fields } : {}) }, status);
  }
}

@Injectable()
export class Validate<T extends z.ZodType> implements PipeTransform<unknown, z.output<T>> {
  constructor(private readonly schema: T) {}

  transform(value: unknown): z.output<T> {
    const result = this.schema.safeParse(value);
    if (result.success) {
      return result.data;
    }
    const fields = Object.fromEntries(
      result.error.issues.flatMap(({ path }) =>
        typeof path[0] === 'string' ? [[path[0], 'Check this value.']] : [],
      ),
    );
    throw new ApiException(
      422,
      'validation_failed',
      'Check the information and try again.',
      fields,
    );
  }
}

export const requestContext = (_request: Request, response: Response, next: NextFunction) => {
  const requestId = randomUUID();
  response.setHeader('X-Request-ID', requestId);
  response.setHeader('Cache-Control', 'no-store');
  next();
};

export const requestId = (response: Response) =>
  String(response.getHeader('X-Request-ID') ?? randomUUID());

export const originGuard =
  (origin: string) => (request: Request, _response: Response, next: NextFunction) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method) || request.get('origin') === origin) {
      next();
      return;
    }
    next(new ApiException(403, 'forbidden', 'This request origin is not allowed.'));
  };

const publicErrors = new Map<number, Pick<ApiError, 'code' | 'message'>>([
  [400, { code: 'bad_request', message: 'The request could not be read.' }],
  [404, { code: 'not_found', message: 'This endpoint does not exist.' }],
  [413, { code: 'request_too_large', message: 'The request is too large.' }],
  [503, { code: 'unavailable', message: 'The service is temporarily unavailable.' }],
]);

/**
 * The status of an error thrown by Express middleware (body-parser raises http-errors, such as
 * 413 for an oversized body). Only client errors it marks as safe to expose are believed.
 */
const middlewareStatus = (exception: unknown) => {
  if (typeof exception !== 'object' || exception === null) {
    return undefined;
  }
  const { status, expose } = exception as { status?: unknown; expose?: unknown };
  if (typeof status !== 'number' || status < 400 || status >= 500 || expose !== true) {
    return undefined;
  }
  // A client error with no answer of its own (415 for an unknown charset, say) reads as 400.
  return publicErrors.has(status) ? status : 400;
};

@Catch()
export class Errors implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const id = requestId(response);
    if (exception instanceof ApiException) {
      response
        .status(exception.getStatus())
        .json({ ...(exception.getResponse() as object), requestId: id });
      return;
    }
    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : (middlewareStatus(exception) ?? 500);
    const publicError = publicErrors.get(status);
    if (publicError) {
      response.status(status).json({ ...publicError, requestId: id });
      return;
    }
    console.error(JSON.stringify({ event: 'request_failed', requestId: id }));
    response
      .status(500)
      .json({ code: 'internal', message: 'Something went wrong. Try again.', requestId: id });
  }
}
