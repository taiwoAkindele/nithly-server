import { Inject, Injectable } from '@nestjs/common';
import express, { type Request, type Response, type Router } from 'express';
import { formDefinition, type ArrivalContext, type FormDefinition } from '@nithly/contracts';
import { ApiException } from '../../common/http.js';
import { countEvent } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { type Config, CONFIG } from '../../config/config.js';
import { FormConfirmations } from '../automation/index.js';
import { FormCatalog } from '../form-catalog/form-catalog.js';
import { withoutRetiredPrivacy } from '../form-catalog/index.js';
import type { Form, FormVersion } from '../form-catalog/forms.repository.js';
import { CollectionGate } from '../privacy/index.js';
import { issueAttempt, SubmissionService } from '../submissions/index.js';
import { WebsiteCatalog, websiteAnalyticsOf } from '../websites/index.js';
import { observedArrival } from '../analytics/index.js';
import { hostedAssets, type HostedAssets } from './hosted-assets.js';
import {
  controls,
  type Entered,
  type PrivacyContact,
  renderForm,
  renderMessage,
  renderSent,
} from './hosted-form.js';

/** Public identifiers are 22 URL-safe characters; anything else is not looked up. */
export const publicIdPattern = /^[A-Za-z0-9_-]{22}$/;
const viewWindowMs = 5 * 60_000;
const viewLimit = 120;
const postWindowMs = 10 * 60_000;
const postLimit = 60;

const closedText = 'This form isn’t accepting responses right now.';
const missingTitle = 'Form not found';
const missingText = 'Check the link, or ask whoever shared it with you.';

type Open = {
  state: 'open';
  form: Form;
  version: FormVersion;
  definition: FormDefinition;
  ancestors: string[];
  contact: PrivacyContact;
  /** The page offers a confirmation by email. */
  confirmation: boolean;
  /** The website records how its hosted forms are reached (its owners' choice). */
  arrivalContext: boolean;
};
type Resolved =
  { state: 'missing' } | { state: 'closed'; title: string; ancestors: string[] } | Open;

/**
 * Finds what the public host may show for a form. Only a live form, on an active website with a
 * verified domain, is shown with its questions; nothing about a draft or archived form is shown,
 * and a missing form looks the same as one in another workspace.
 */
@Injectable()
export class HostedForms {
  constructor(
    private readonly rateLimitsRepository: RateLimitsRepository,
    private readonly forms: FormCatalog,
    private readonly websites: WebsiteCatalog,
    private readonly collection: CollectionGate,
    private readonly confirmations: FormConfirmations,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async resolve(publicId: string): Promise<Resolved> {
    if (!publicIdPattern.test(publicId)) {
      return { state: 'missing' };
    }
    const published = await this.forms.findPublished(publicId);
    const form = published?.form;
    if (!published || !form?.currentVersionId || ['draft', 'archived'].includes(form.status)) {
      return { state: 'missing' };
    }
    const { scope } = published;
    const [version, website, domains] = await Promise.all([
      this.forms.version(scope, form.currentVersionId, form._id),
      this.websites.find(scope, form.websiteId),
      this.websites.verifiedHostnames(scope, form.websiteId),
    ]);
    const definition = formDefinition.safeParse(
      version && withoutRetiredPrivacy(version.definition),
    );
    if (!version || !website || !definition.success) {
      return { state: 'missing' };
    }
    // Only the website's own verified domains may frame its forms. On a local instance a
    // developer may serve such a domain over plain HTTP from their own machine.
    const ancestors = domains.flatMap((hostname) =>
      this.config.surfaces.localInstance
        ? [`https://${hostname}`, `http://${hostname}`]
        : [`https://${hostname}`],
    );
    if (form.status !== 'live' || website.status !== 'active' || domains.length === 0) {
      return { state: 'closed', title: definition.data.title, ancestors };
    }
    // Not ready for real responses: shown as closed, so nobody fills in a form that can't be
    // sent. Intake checks again inside its transaction.
    const { blockers, privacy, workspaceName } = await this.collection.eligibility(scope);
    if (blockers.length > 0) {
      return { state: 'closed', title: definition.data.title, ancestors };
    }
    return {
      state: 'open',
      form,
      version,
      definition: definition.data,
      ancestors,
      contact: {
        policyUrl: definition.data.privacy.policyUrl ?? privacy?.privacyPolicyUrl ?? null,
        workspaceName,
      },
      confirmation:
        definition.data.emailFieldId !== null &&
        definition.data.emailFieldId !== undefined &&
        (await this.confirmations.offered(scope, form._id)),
      arrivalContext: websiteAnalyticsOf(website).arrivalContext,
    };
  }

  issue(open: Open, context?: ArrivalContext) {
    const secret = this.config.surfaces.formsSecret;
    if (!secret) {
      throw new ApiException(404, 'not_found', 'This endpoint does not exist.');
    }
    return issueAttempt(secret, open.form._id, open.version._id, new Date(), context);
  }

  /**
   * How a hosted page was reached, when arrival context is on (analytics decision A4): its
   * campaign tags and the referring site, sealed in the attempt token. An embedded form's comes
   * from the business's page instead.
   */
  arrival(request: Request, embedded: boolean, open: Open) {
    if (!this.config.analytics.arrivalContext || !open.arrivalContext || embedded) {
      return undefined;
    }
    const own = this.config.surfaces.public ? [this.config.surfaces.public.hostname] : [];
    return observedArrival(request.query as Record<string, unknown>, request.get('referer'), own);
  }

  /** Counts a request from one client; false once it has made too many. */
  async allow(kind: 'view' | 'post', client: string | undefined) {
    const [windowMs, limit] =
      kind === 'view' ? [viewWindowMs, viewLimit] : [postWindowMs, postLimit];
    const count = await countEvent(
      this.rateLimitsRepository,
      `form-${kind}:ip`,
      client ?? 'unknown',
      windowMs,
    );
    return count !== null && count <= limit;
  }
}

export const pageHeaders = (response: Response, ancestors: readonly string[]) => {
  response.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'none'",
      "style-src 'self'",
      "script-src 'self'",
      "img-src 'self'",
      "form-action 'self'",
      "base-uri 'none'",
      `frame-ancestors ${ancestors.length > 0 ? ancestors.join(' ') : "'none'"}`,
    ].join('; '),
  );
  // Each view carries its own attempt token, so nothing here may be cached or reused.
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Robots-Tag', 'noindex');
  response.type('html');
};

const single = (value: unknown) => (typeof value === 'string' ? value : undefined);

/** An embedded form's arrival context, posted as bounded JSON; anything else is ignored. */
const readContext = (value: string | undefined): unknown => {
  if (!value || value.length > 2_048) {
    return undefined;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
};

/** Splits a browser's post into the form's own controls and the answers, keyed by field. */
const readPost = (body: unknown) => {
  const entered: Entered = {};
  const answers: Record<string, string | string[]> = {};
  if (typeof body === 'object' && body !== null) {
    for (const [key, value] of Object.entries(body)) {
      if (typeof value !== 'string' && !Array.isArray(value)) {
        continue;
      }
      const list = Array.isArray(value) ? value.filter((item) => typeof item === 'string') : value;
      entered[key] = list;
      if (!Object.values(controls).includes(key as (typeof controls)[keyof typeof controls])) {
        answers[key] = list;
      }
    }
  }
  return {
    entered,
    answers,
    token: single(entered[controls.token]),
    honeypot: single(entered[controls.honeypot]),
    consent: single(entered[controls.consent]),
    confirmation: single(entered[controls.confirmation]),
    channel: entered[controls.channel] === 'embed' ? ('embed' as const) : ('hosted' as const),
    session: single(entered[controls.session]),
    context: readContext(single(entered[controls.context])),
  };
};

/**
 * The hosted page and its assets, served on the public host as plain Express routes: they
 * answer with HTML, outside the JSON API's prefix.
 */
export const hostedPages = (
  hosted: HostedForms,
  submissions: SubmissionService,
  config: Config,
) => {
  const assets: HostedAssets = hostedAssets(
    config.surfaces.public?.origin ?? '',
    config.analytics.arrivalContext,
  );
  const router: Router = express.Router();

  for (const asset of assets.all) {
    router.get(asset.path, (_request, response) => {
      response.setHeader('Content-Type', asset.contentType);
      response.setHeader('Cache-Control', asset.cacheControl);
      if (asset.crossOrigin) {
        response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      }
      response.send(asset.body);
    });
  }

  const missing = (response: Response, embedded: boolean) => {
    pageHeaders(response, []);
    response.status(404).send(renderMessage(missingTitle, missingText, assets, embedded));
  };
  const busy = (response: Response, embedded: boolean, ancestors: readonly string[] = []) => {
    pageHeaders(response, ancestors);
    response
      .status(429)
      .send(
        renderMessage(
          'Please wait a moment',
          'There have been too many requests from your connection. Wait a few minutes and try again.',
          assets,
          embedded,
        ),
      );
  };

  router.get('/f/:publicId', async (request: Request, response: Response) => {
    const embedded = request.query['embed'] === '1';
    if (!(await hosted.allow('view', request.ip))) {
      busy(response, embedded);
      return;
    }
    const resolved = await hosted.resolve(String(request.params['publicId']));
    if (resolved.state === 'missing') {
      missing(response, embedded);
      return;
    }
    pageHeaders(response, resolved.ancestors);
    if (resolved.state === 'closed') {
      response.send(renderMessage(resolved.title, closedText, assets, embedded));
      return;
    }
    response.send(
      renderForm({
        publicId: resolved.form.publicId,
        definition: resolved.definition,
        token: hosted.issue(resolved, hosted.arrival(request, embedded, resolved)),
        embedded,
        assets,
        contact: resolved.contact,
        confirmation: resolved.confirmation,
      }),
    );
  });

  router.post('/f/:publicId', async (request: Request, response: Response) => {
    const embedded = request.query['embed'] === '1';
    const publicId = String(request.params['publicId']);
    if (!(await hosted.allow('post', request.ip))) {
      busy(response, embedded);
      return;
    }
    const posted = readPost(request.body);
    const resolved = await hosted.resolve(publicId);
    if (resolved.state === 'missing') {
      missing(response, embedded);
      return;
    }
    pageHeaders(response, resolved.ancestors);
    try {
      await submissions.submitPublic({
        channel: posted.channel,
        publicId,
        token: posted.token,
        answers: posted.answers,
        honeypot: posted.honeypot,
        marketingConsent: posted.consent,
        confirmationEmail: posted.confirmation,
        client: request.ip,
        session: posted.session,
        context: posted.context,
      });
      // Shown only after the submission committed. A replay shows the same confirmation.
      if (resolved.state === 'open') {
        response.send(renderSent(resolved.definition, assets, embedded));
      } else {
        response.send(
          renderMessage(resolved.title, 'Thank you. Your response was received.', assets, embedded),
        );
      }
    } catch (error) {
      if (!(error instanceof ApiException)) {
        throw error;
      }
      const { code, fields } = error.getResponse() as {
        code: string;
        fields?: Record<string, string>;
      };
      if (error.getStatus() === 429) {
        busy(response, embedded, resolved.ancestors);
        return;
      }
      if (resolved.state !== 'open' || code === 'form_closed') {
        response
          .status(409)
          .send(
            renderMessage(
              resolved.state === 'open' ? resolved.definition.title : resolved.title,
              closedText,
              assets,
              embedded,
            ),
          );
        return;
      }
      if (code === 'not_found') {
        missing(response, embedded);
        return;
      }
      const page = {
        publicId,
        definition: resolved.definition,
        embedded,
        assets,
        contact: resolved.contact,
        confirmation: resolved.confirmation,
        entered: posted.entered,
      };
      if (code === 'validation_failed' && fields && posted.token) {
        // The same attempt, corrected: it keeps its token, so a retry is still recognised.
        response.status(422).send(renderForm({ ...page, token: posted.token, errors: fields }));
        return;
      }
      const notices: Record<string, string> = {
        form_changed:
          'This form has changed since you opened it. Check your answers and send it again.',
        attempt_expired: 'This page was open too long. Check your answers and send it again.',
        submission_conflict:
          'You already sent a response from this page. To send another, fill in the form again.',
      };
      const notice =
        notices[code] ?? 'Your response couldn’t be read. Check your answers and send it again.';
      response.status(error.getStatus()).send(
        renderForm({
          ...page,
          entered: code === 'submission_conflict' ? {} : posted.entered,
          token: hosted.issue(resolved),
          notice,
        }),
      );
    }
  });

  return router;
};

export type JsonSubmission = {
  token?: unknown;
  answers?: unknown;
  honeypot?: unknown;
  marketingConsent?: unknown;
  confirmationEmail?: unknown;
  channel?: unknown;
  session?: unknown;
  context?: unknown;
};
