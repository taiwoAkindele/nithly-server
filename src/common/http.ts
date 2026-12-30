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
import { MongoServerError } from 'mongodb';
import type { ApiError } from '@nithly/contracts';
import { z } from 'zod';
import { describeError, type Logger } from '../platform/logging/logger.js';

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

/** A request ID a proxy may pass on: short, and nothing but identifier characters. */
const forwardedRequestId = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * Gives every request an ID, returned as X-Request-ID and written in its log lines. One set by a
 * trusted proxy (TRUST_PROXY) is kept, so a request can be followed across both; any other is
 * replaced.
 */
export const requestContext =
  (trusted: (address: string, hop: number) => boolean) =>
  (request: Request, response: Response, next: NextFunction) => {
    const forwarded = request.get('x-request-id');
    const peer = request.socket.remoteAddress ?? '';
    const requestId =
      forwarded && forwardedRequestId.test(forwarded) && trusted(peer, 0)
        ? forwarded
        : randomUUID();
    response.setHeader('X-Request-ID', requestId);
    response.setHeader('Cache-Control', 'no-store');
    next();
  };

/** The route's template, never the path that was asked for (it holds identifiers). */
const routeTemplate = (request: Request) => {
  const route = (request as Request & { route?: { path?: unknown } }).route;
  return typeof route?.path === 'string' ? `${request.baseUrl}${route.path}` : 'unmatched';
};

/**
 * One line per request, written when the response is sent: method, route template, status,
 * duration, request ID and surface. Never bodies, query strings, cookies, addresses or agents.
 */
export const requestLog =
  (logger: Logger) => (request: Request, response: Response, next: NextFunction) => {
    const started = process.hrtime.bigint();
    response.on('finish', () => {
      const status = response.statusCode;
      // Set by the host routing in platform/public-host.
      const surface = response.locals['surface'] as 'dashboard' | 'public' | undefined;
      const fields = {
        event: 'request',
        method: request.method,
        route: routeTemplate(request),
        status,
        durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
        requestId: requestId(response),
        ...(surface && { surface }),
      };
      if (status >= 500) {
        logger.error(fields);
      } else {
        logger.info(fields);
      }
    });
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

/** MongoDB stopped a query at its time limit (MaxTimeMSExpired, ExceededTimeLimit). */
const tookTooLong = (exception: unknown) =>
  exception instanceof MongoServerError && (exception.code === 50 || exception.code === 262);

@Catch()
export class Errors implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const id = requestId(response);
    if (exception instanceof ApiException) {
      response
        .status(exception.getStatus())
        .json({ ...(exception.getResponse() as object), requestId: id });
      return;
    }
    if (tookTooLong(exception)) {
      this.logger.warn({ event: 'query_timeout', requestId: id, ...describeError(exception) });
      response.status(503).json({
        code: 'unavailable',
        message: 'This is taking too long to work out. Try a shorter period, or try again shortly.',
        requestId: id,
      });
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
    // The class, code and stack frames: never the message, which may quote what was sent.
    this.logger.error({ event: 'request_failed', requestId: id, ...describeError(exception) });
    response
      .status(500)
      .json({ code: 'internal', message: 'Something went wrong. Try again.', requestId: id });
  }
}
