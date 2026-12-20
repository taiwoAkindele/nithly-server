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
    const status = exception instanceof HttpException ? exception.getStatus() : 500;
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
