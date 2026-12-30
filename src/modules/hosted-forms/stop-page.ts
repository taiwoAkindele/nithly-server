import express, { type Request, type Response, type Router } from 'express';
import type { Config } from '../../config/config.js';
import { type StopLinks, stopPath } from '../messaging/index.js';
import { hostedAssets } from './hosted-assets.js';
import { renderMessage, renderStop } from './hosted-form.js';
import { type HostedForms, pageHeaders } from './hosted-forms.service.js';

/**
 * The page behind "Stop these emails". Opening it changes nothing; the button does, and so does
 * a mail program's own unsubscribe control, which posts here directly.
 */
export const stopPages = (links: StopLinks, hosted: HostedForms, config: Config): Router => {
  const router: Router = express.Router();
  const assets = hostedAssets(
    config.surfaces.public?.origin ?? '',
    config.analytics.arrivalContext,
  );
  const page = `${stopPath}/:token`;
  const invalid = (response: Response) => {
    response
      .status(404)
      .send(
        renderMessage(
          'This link isn’t valid',
          'Open the link from the email again. If it was split over two lines, copy all of it.',
          assets,
          false,
        ),
      );
  };
  const handle =
    (kind: 'view' | 'post', answer: (token: string, response: Response) => Promise<void>) =>
    async (request: Request, response: Response) => {
      pageHeaders(response, []);
      if (!(await hosted.allow(kind, request.ip))) {
        response
          .status(429)
          .send(
            renderMessage(
              'Please wait a moment',
              'There have been too many requests from your connection. Wait a few minutes and try again.',
              assets,
              false,
            ),
          );
        return;
      }
      await answer(String(request.params['token']), response);
    };

  router.get(
    page,
    handle('view', async (token, response) => {
      const business = await links.about(token);
      if (!business) {
        invalid(response);
        return;
      }
      response.send(renderStop(business.name, `${stopPath}/${encodeURIComponent(token)}`, assets));
    }),
  );
  router.post(
    page,
    handle('post', async (token, response) => {
      const business = await links.stop(token);
      if (!business) {
        invalid(response);
        return;
      }
      response.send(
        renderMessage(
          'You won’t get these emails any more',
          `${business.name} won’t email you about responses to its forms. This doesn’t change anything else you agreed to with them.`,
          assets,
          false,
        ),
      );
    }),
  );
  return router;
};
