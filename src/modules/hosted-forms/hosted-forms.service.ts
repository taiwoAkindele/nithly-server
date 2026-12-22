import { Inject, Injectable } from '@nestjs/common';
import express, { type Request, type Response, type Router } from 'express';
import { collectionBlockers, formDefinition, type FormDefinition } from '@nithly/contracts';
import { ApiException } from '../../common/http.js';
import { countEvent } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { type Config, CONFIG } from '../../config/config.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { type Form, FormsRepository, type FormVersion } from '../form-catalog/forms.repository.js';
import { collectionStateOf } from '../privacy/collection-state.js';
import { PrivacyRepository } from '../privacy/privacy.repository.js';
import { issueAttempt } from '../submissions/attempt-token.js';
import { SubmissionService } from '../submissions/submissions.service.js';
import { WebsitesRepository } from '../websites/websites.repository.js';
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
    private readonly formsRepository: FormsRepository,
    private readonly websitesRepository: WebsitesRepository,
    private readonly privacyRepository: PrivacyRepository,
    private readonly workspacesRepository: WorkspacesRepository,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async resolve(publicId: string): Promise<Resolved> {
    if (!publicIdPattern.test(publicId)) {
      return { state: 'missing' };
    }
    const form = await this.formsRepository.forms.findOne({ publicId });
    if (!form?.currentVersionId || form.status === 'draft' || form.status === 'archived') {
      return { state: 'missing' };
    }
    const [version, website, domains] = await Promise.all([
      this.formsRepository.formVersions.findOne({ _id: form.currentVersionId, formId: form._id }),
      this.websitesRepository.websites.findOne({ _id: form.websiteId, orgId: form.orgId }),
      this.websitesRepository.websiteDomains
        .find(
          { orgId: form.orgId, websiteId: form.websiteId, status: 'verified' },
          { projection: { hostname: 1 } },
        )
        .toArray(),
    ]);
    const definition = formDefinition.safeParse(version?.definition);
    if (!version || !website || !definition.success) {
      return { state: 'missing' };
    }
    // Only the website's own verified domains may frame its forms. Outside production a
    // developer may serve such a domain over plain HTTP from their own machine.
    const ancestors = domains.flatMap(({ hostname }) =>
      this.config.production
        ? [`https://${hostname}`]
        : [`https://${hostname}`, `http://${hostname}`],
    );
    if (form.status !== 'live' || website.status !== 'active' || domains.length === 0) {
      return { state: 'closed', title: definition.data.title, ancestors };
    }
    const [privacy, organization] = await Promise.all([
      this.privacyRepository.privacySettings.findOne({ orgId: form.orgId }),
      this.workspacesRepository.organizations.findOne(
        { _id: form.orgId },
        { projection: { collectionHold: 1 } },
      ),
    ]);
    // Not ready for real responses: shown as closed, so nobody fills in a form that can't be
    // sent. Intake checks again inside its transaction.
    const blocked = collectionBlockers(
      privacy,
      collectionStateOf(organization, privacy, this.config),
      definition.data.privacy.policyUrl,
    );
    if (blocked.length > 0) {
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
        controllerName: privacy?.controllerName ?? null,
        privacyEmail: privacy?.privacyEmail ?? null,
      },
    };
  }

  issue(open: Open) {
    const secret = this.config.FORMS_SECRET;
    if (!secret) {
      throw new ApiException(404, 'not_found', 'This endpoint does not exist.');
    }
    return issueAttempt(secret, open.form._id, open.version._id);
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

const pageHeaders = (response: Response, ancestors: readonly string[]) => {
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
    channel: entered[controls.channel] === 'embed' ? ('embed' as const) : ('hosted' as const),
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
  const assets: HostedAssets = hostedAssets(config.publicOrigin?.origin ?? '');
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
        token: hosted.issue(resolved),
        embedded,
        assets,
        contact: resolved.contact,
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
        client: request.ip,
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
  channel?: unknown;
};
