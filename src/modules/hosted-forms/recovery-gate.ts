import { apiBase } from '@nithly/contracts';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ApiException } from '../../common/http.js';
import type { Config } from '../../config/config.js';
import type { Continuity } from '../../platform/safety/continuity.js';
import { stopPath } from '../messaging/index.js';
import { hostedAssets } from './hosted-assets.js';
import { renderMessage } from './hosted-form.js';
import { pageHeaders } from './hosted-forms.service.js';

const retryAfterSeconds = 300;
/** Health checks, files that hold no data, and asking a business to stop its emails. */
const alwaysOpen = [
  `${apiBase}/health/`,
  '/assets/forms/',
  '/assets/analytics/',
  `${stopPath}/`,
] as const;

/**
 * While a restored database is being put right, nothing it says about access is believed and
 * nothing new is taken in, as it could be lost again. It runs before anything reads a session or
 * a body. Senders are told to try again, and none is ever told that something was saved.
 */
export const recoveryGate = (continuity: Continuity, config: Config): RequestHandler => {
  const assets = hostedAssets(
    config.surfaces.public?.origin ?? '',
    config.analytics.arrivalContext,
  );
  return (request: Request, response: Response, next: NextFunction) => {
    const path = request.path.toLowerCase();
    if (alwaysOpen.some((prefix) => path.startsWith(prefix))) {
      next();
      return;
    }
    continuity
      .locked()
      .then((lock) => {
        if (!lock) {
          next();
          return;
        }
        response.setHeader('Retry-After', String(retryAfterSeconds));
        response.setHeader('Cache-Control', 'no-store');
        if (!path.startsWith('/f/')) {
          next(
            new ApiException(
              503,
              'unavailable',
              'Nithly is temporarily unavailable. Nothing was saved. Try again later.',
            ),
          );
          return;
        }
        // It says the same on any website and has nothing to press, so any may frame it.
        pageHeaders(response, ['*']);
        response
          .status(503)
          .send(
            renderMessage(
              'This form is temporarily unavailable',
              request.method === 'POST'
                ? 'Your response wasn’t saved. Go back to the form and send it again later.'
                : 'Come back later to fill it in.',
              assets,
              request.query['embed'] === '1',
            ),
          );
      })
      .catch(next);
  };
};
