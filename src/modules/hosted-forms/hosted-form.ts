import { answerMessage, type FormDefinition, type FormField } from '@nithly/contracts';
import { formPagePath, type HostedAssets } from './hosted-assets.js';

/**
 * Server-rendered HTML for the hosted form page. Everything a person typed or a workspace wrote
 * passes through `escape`; nothing is ever inserted as markup.
 */

const escape = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

/** Names of the form's own inputs. Answers use the field identifiers, which never start with _. */
export const controls = {
  token: '_token',
  honeypot: '_contact_preference',
  consent: '_consent',
  confirmation: '_confirmation',
  channel: '_channel',
  /** Attribution, filled by the page's own script: the visit reference and the embed's context. */
  session: '_session',
  context: '_context',
} as const;

/** The values a person entered, as the browser posted them. */
export type Entered = Record<string, string | string[] | undefined>;

export type PrivacyContact = {
  /** The form's policy link, or the workspace's; null when there is none. */
  policyUrl: string | null;
  workspaceName: string | null;
};

type Shell = {
  title: string;
  assets: HostedAssets;
  embedded: boolean;
  body: string;
};

const shell = ({ title, assets, embedded, body }: Shell) =>
  [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex">',
    `<title>${escape(title)}</title>`,
    `<link rel="stylesheet" href="${assets.style.path}">`,
    `<script src="${assets.script.path}" defer></script>`,
    '</head>',
    `<body${embedded ? ' class="embedded"' : ''}>`,
    `<main class="page"><div class="card">${body}</div></main>`,
    '</body>',
    '</html>',
  ].join('\n');

const inputId = (field: FormField) => `q-${field.id}`;

const asList = (value: string | string[] | undefined) => {
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
};

const firstValue = (value: string | string[] | undefined) => asList(value)[0] ?? '';

const describedBy = (field: FormField, error: string | undefined) => {
  const ids = [
    ...(field.help ? [`${inputId(field)}-hint`] : []),
    ...(error ? [`${inputId(field)}-error`] : []),
  ];
  return ids.length > 0 ? ` aria-describedby="${ids.join(' ')}"` : '';
};

const labelText = (field: FormField) =>
  `${escape(field.label)}${field.required ? '' : ' <span class="optional">(optional)</span>'}`;

const hintAndError = (field: FormField, error: string | undefined) =>
  [
    field.help ? `<p class="hint" id="${inputId(field)}-hint">${escape(field.help)}</p>` : '',
    error
      ? `<p class="error" id="${inputId(field)}-error"><span class="visually-hidden">Error: </span>${escape(error)}</p>`
      : '',
  ].join('');

const textInput = (field: FormField, value: string, error: string | undefined) => {
  const common = `id="${inputId(field)}" name="${field.id}"${describedBy(field, error)}${
    error ? ' aria-invalid="true"' : ''
  }${field.required ? ' aria-required="true"' : ''}`;
  const placeholder =
    'placeholder' in field && field.placeholder
      ? ` placeholder="${escape(field.placeholder)}"`
      : '';
  switch (field.type) {
    case 'long_text':
      return `<textarea ${common} rows="5" maxlength="${field.maxLength}"${placeholder}>${escape(value)}</textarea>`;
    case 'short_text':
      return `<input ${common} type="text" maxlength="${field.maxLength}" value="${escape(value)}"${placeholder}>`;
    case 'email':
      return `<input ${common} type="email" autocomplete="email" spellcheck="false" value="${escape(value)}"${placeholder}>`;
    case 'phone':
      return `<input ${common} type="tel" autocomplete="tel" value="${escape(value)}"${placeholder}>`;
    case 'number':
      return `<input ${common} type="text" inputmode="${field.integer ? 'numeric' : 'decimal'}" value="${escape(value)}"${placeholder}>`;
    default:
      return '';
  }
};

const renderField = (field: FormField, entered: Entered, error: string | undefined) => {
  const invalid = error ? ' invalid' : '';
  if (field.type === 'single_choice' || field.type === 'multiple_choice') {
    const chosen = asList(entered[field.id]);
    const kind = field.type === 'single_choice' ? 'radio' : 'checkbox';
    const options = field.options
      .map(
        (option, index) =>
          `<label class="choice"><input type="${kind}" name="${field.id}" value="${option.id}"${
            index === 0 ? ` id="${inputId(field)}"` : ''
          }${chosen.includes(option.id) ? ' checked' : ''}><span>${escape(option.label)}</span></label>`,
      )
      .join('');
    return `<fieldset class="field${invalid}"${describedBy(field, error)}${
      field.required && kind === 'radio' ? ' aria-required="true"' : ''
    }><legend>${labelText(field)}</legend>${hintAndError(field, error)}${options}</fieldset>`;
  }
  return `<div class="field${invalid}"><label for="${inputId(field)}">${labelText(field)}</label>${hintAndError(
    field,
    error,
  )}${textInput(field, firstValue(entered[field.id]), error)}</div>`;
};

const consentBox = (definition: FormDefinition, entered: Entered) => {
  const { marketingConsent } = definition.privacy;
  if (!marketingConsent) {
    return '';
  }
  return `<div class="field"><label class="choice"><input type="checkbox" name="${controls.consent}" value="yes"${
    firstValue(entered[controls.consent]) === 'yes' ? ' checked' : ''
  }><span>${escape(marketingConsent.wording)} <span class="optional">(optional)</span></span></label></div>`;
};

/** Never ticked for anyone: the email goes only to someone who asked for it here. */
const confirmationBox = (offered: boolean, entered: Entered) =>
  offered
    ? `<div class="field"><label class="choice"><input type="checkbox" name="${controls.confirmation}" value="yes"${
        firstValue(entered[controls.confirmation]) === 'yes' ? ' checked' : ''
      }><span>Receive an email confirming your submission <span class="optional">(optional)</span></span></label></div>`
    : '';

/**
 * One small line under the button, only when there is a privacy policy to link: a business may
 * explain its privacy elsewhere on its own website. On the hosted page the link names the
 * workspace, because the address is Nithly's; embedded, the form already sits on its own site.
 */
const privacyLine = (contact: PrivacyContact, embedded: boolean) => {
  if (!contact.policyUrl) {
    return '';
  }
  const text =
    !embedded && contact.workspaceName
      ? `${escape(contact.workspaceName)} privacy policy`
      : 'Privacy policy';
  return `<p class="privacy"><a href="${escape(contact.policyUrl)}" target="_blank" rel="noopener noreferrer">${text}<span class="visually-hidden"> (opens in a new tab)</span></a></p>`;
};

export type FormPage = {
  publicId: string;
  definition: FormDefinition;
  token: string;
  embedded: boolean;
  assets: HostedAssets;
  contact: PrivacyContact;
  /** Offer a confirmation by email. */
  confirmation: boolean;
  entered?: Entered;
  /** Answer problems by field, as the server's codes. */
  errors?: Record<string, string>;
  /** A problem with the whole attempt, such as the form having changed. */
  notice?: string;
};

export const renderForm = (page: FormPage) => {
  const { definition, entered = {}, errors = {} } = page;
  const messages = Object.fromEntries(
    definition.fields.flatMap((field) => {
      const code = errors[field.id];
      return code ? [[field.id, answerMessage(field, code)]] : [];
    }),
  );
  const problems = definition.fields.filter((field) => messages[field.id]);
  const summary =
    problems.length > 0
      ? `<div class="summary" role="alert" tabindex="-1" data-focus aria-labelledby="problems-title"><h2 id="problems-title">${
          problems.length === 1
            ? 'There’s a problem with 1 answer'
            : `There’s a problem with ${problems.length} answers`
        }</h2><ul>${problems
          .map(
            (field) =>
              `<li><a href="#${inputId(field)}">${escape(field.label)}: ${escape(messages[field.id] ?? '')}</a></li>`,
          )
          .join('')}</ul></div>`
      : '';
  const notice = page.notice
    ? `<div class="notice" role="alert" tabindex="-1" data-focus><p>${escape(page.notice)}</p></div>`
    : '';
  const action = `${formPagePath(page.publicId)}${page.embedded ? '?embed=1' : ''}`;
  const body = [
    `<h1>${escape(definition.title)}</h1>`,
    definition.intro ? `<p class="intro">${escape(definition.intro)}</p>` : '',
    summary,
    notice,
    `<form method="post" action="${action}" novalidate data-form>`,
    `<input type="hidden" name="${controls.token}" value="${escape(page.token)}">`,
    `<input type="hidden" name="${controls.channel}" value="${page.embedded ? 'embed' : 'hosted'}">`,
    `<input type="hidden" name="${controls.session}" value="${escape(firstValue(entered[controls.session]))}" data-session>`,
    `<input type="hidden" name="${controls.context}" value="${escape(firstValue(entered[controls.context]))}" data-context>`,
    `<div class="trap" aria-hidden="true"><label for="trap">Leave this empty</label><input id="trap" type="text" name="${controls.honeypot}" tabindex="-1" autocomplete="off"></div>`,
    definition.fields.map((field) => renderField(field, entered, messages[field.id])).join('\n'),
    consentBox(definition, entered),
    confirmationBox(page.confirmation, entered),
    '<button type="submit" data-label="Submit">Submit</button>',
    privacyLine(page.contact, page.embedded),
    '</form>',
  ].join('\n');
  return shell({ title: definition.title, assets: page.assets, embedded: page.embedded, body });
};

export const renderSent = (definition: FormDefinition, assets: HostedAssets, embedded: boolean) =>
  shell({
    title: definition.title,
    assets,
    embedded,
    body: `<h1 tabindex="-1" data-focus>${escape(definition.title)}</h1><div role="status"><p>${escape(
      definition.successMessage,
    )}</p></div>`,
  });

/** Asks before stopping: a mail scanner that only opens links must not stop anything. */
export const renderStop = (business: string, action: string, assets: HostedAssets) =>
  shell({
    title: 'Stop these emails',
    assets,
    embedded: false,
    body: [
      '<h1>Stop these emails?</h1>',
      `<p class="intro">${escape(business)} won’t email you about responses to its forms any more. Emails from other businesses aren’t affected.</p>`,
      `<form method="post" action="${escape(action)}"><button type="submit">Stop these emails</button></form>`,
    ].join('\n'),
  });

/** A page with only a heading and a sentence: a closed, missing or busy form. */
export const renderMessage = (
  title: string,
  message: string,
  assets: HostedAssets,
  embedded: boolean,
) =>
  shell({
    title,
    assets,
    embedded,
    body: `<h1>${escape(title)}</h1><p>${escape(message)}</p>`,
  });
