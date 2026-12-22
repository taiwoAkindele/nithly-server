import { z } from 'zod';

/**
 * Field and option identifiers are made by the server and never reused. A field that is
 * removed and added again gets a new identifier, so it never inherits the old answers.
 */
export const fieldId = z.string().regex(/^fld_[A-Za-z0-9_-]{16}$/);
export const optionId = z.string().regex(/^opt_[A-Za-z0-9_-]{16}$/);
/**
 * What an editor sends for a field or option it has just added. The server replaces it with a
 * new identifier when the draft is saved.
 */
export const newRef = z.string().regex(/^new_[A-Za-z0-9_-]{1,32}$/);
/** The length of a stored identifier, used to size the largest possible submission. */
const identifierLength = 20;

/**
 * The largest request body intake accepts. Every published form must fit inside it even when
 * every answer is as long as allowed and written in characters that encode to the most bytes,
 * so a valid submission is never refused for its size (see `largestSubmissionBytes`).
 */
export const intakeBodyLimitBytes = 128 * 1024;
/** Room for the attempt token, the honeypot and form encoding overhead. */
const intakeOverheadBytes = 4 * 1024;
/**
 * Answers are measured in characters (code points). One can take four UTF-8 bytes, and URL-encoding
 * each byte as %XX makes twelve, so a page posting without JavaScript always fits.
 */
const bytesPerCharacter = 12;
/**
 * The largest body the dashboard sends for a form: a draft at every limit, or a test submission.
 * The other dashboard requests keep their smaller limit.
 */
export const formRequestLimitBytes = 512 * 1024;

export const formLimits = {
  fields: 30,
  title: 120,
  intro: 1_000,
  successMessage: 500,
  label: 120,
  help: 300,
  placeholder: 120,
  options: 50,
  /** Options across all of a form's choice fields. */
  totalOptions: 200,
  optionLabel: 200,
  shortText: 500,
  longText: 5_000,
  phone: 40,
  /** Characters accepted for a number answer, sign and decimal point included. */
  number: 32,
  purpose: 500,
  notice: 2_000,
  consentWording: 1_000,
} as const;

/**
 * Three versions of one form shape:
 * - `publish`: complete, as every published version and every test must be;
 * - `draft`: as stored while editing, where text may still be empty;
 * - `input`: a draft as an editor sends it, where new fields and options carry a `new_` reference.
 */
type Mode = 'publish' | 'draft' | 'input';

const makeForm = (mode: Mode) => {
  const strict = mode === 'publish';
  const text = (maximum: number) =>
    strict ? z.string().trim().min(1).max(maximum) : z.string().trim().max(maximum);
  const optionalText = (maximum: number) => z.string().trim().max(maximum).optional();
  const fieldKey = mode === 'input' ? z.union([fieldId, newRef]) : fieldId;
  const optionKey = mode === 'input' ? z.union([optionId, newRef]) : optionId;

  const base = {
    id: fieldKey,
    label: text(formLimits.label),
    help: optionalText(formLimits.help),
    required: z.boolean(),
  };
  const withPlaceholder = { ...base, placeholder: optionalText(formLimits.placeholder) };
  const lengthRule = (maximum: number) => ({
    minLength: z.number().int().min(1).max(maximum).optional(),
    maxLength: z.number().int().min(1).max(maximum),
  });
  const option = z.strictObject({ id: optionKey, label: text(formLimits.optionLabel) });
  // A draft may hold a choice field before its options are written.
  const options = (minimum: number) =>
    z
      .array(option)
      .min(strict ? minimum : 0)
      .max(formLimits.options);

  const field = z.discriminatedUnion('type', [
    z.strictObject({
      ...withPlaceholder,
      type: z.literal('short_text'),
      ...lengthRule(formLimits.shortText),
    }),
    z.strictObject({
      ...withPlaceholder,
      type: z.literal('long_text'),
      ...lengthRule(formLimits.longText),
    }),
    z.strictObject({ ...withPlaceholder, type: z.literal('email') }),
    z.strictObject({ ...withPlaceholder, type: z.literal('phone') }),
    z.strictObject({
      ...withPlaceholder,
      type: z.literal('number'),
      integer: z.boolean(),
      min: z.number().finite().optional(),
      max: z.number().finite().optional(),
    }),
    z.strictObject({ ...base, type: z.literal('single_choice'), options: options(2) }),
    z.strictObject({
      ...base,
      type: z.literal('multiple_choice'),
      options: options(1),
      minSelected: z.number().int().min(1).max(formLimits.options).optional(),
      maxSelected: z.number().int().min(1).max(formLimits.options).optional(),
    }),
  ]);

  const privacy = z.strictObject({
    purpose: text(formLimits.purpose),
    lawfulBasis: strict ? lawfulBasis : lawfulBasis.nullable(),
    notice: text(formLimits.notice),
    /** Null: the workspace's privacy policy. */
    policyUrl: httpsUrl.nullable(),
    /** Days accepted responses are kept. Null: the workspace default. */
    retentionDays: retentionDays.nullable(),
    /**
     * An optional box for marketing consent, never ticked in advance and never required. Null:
     * the form doesn't ask. The exact wording is kept as evidence with each consent given.
     */
    marketingConsent: z
      .strictObject({
        purpose: text(formLimits.purpose),
        wording: text(formLimits.consentWording),
      })
      .nullable(),
  });

  return z
    .strictObject({
      title: text(formLimits.title),
      intro: optionalText(formLimits.intro),
      successMessage: text(formLimits.successMessage),
      fields: z
        .array(field)
        .min(strict ? 1 : 0)
        .max(formLimits.fields),
      /** The email field that identifies the person submitting, for search and data requests. */
      emailFieldId: fieldKey.nullable(),
      privacy,
    })
    .superRefine((definition, context) => {
      const fieldIds = new Set<string>();
      const optionIds = new Set<string>();
      let optionCount = 0;
      definition.fields.forEach((item, index) => {
        const at = (...path: (string | number)[]) => ['fields', index, ...path];
        if (fieldIds.has(item.id)) {
          context.addIssue({ code: 'custom', path: at('id'), message: 'duplicate_field' });
        }
        fieldIds.add(item.id);
        if ('options' in item) {
          optionCount += item.options.length;
          item.options.forEach((choice, optionIndex) => {
            if (optionIds.has(choice.id)) {
              context.addIssue({
                code: 'custom',
                path: at('options', optionIndex, 'id'),
                message: 'duplicate_option',
              });
            }
            optionIds.add(choice.id);
          });
        }
        if (!rangesInOrder(item)) {
          context.addIssue({ code: 'custom', path: at(), message: 'invalid_range' });
        }
      });
      if (optionCount > formLimits.totalOptions) {
        context.addIssue({ code: 'custom', path: ['fields'], message: 'too_many_options' });
      }
      if (definition.emailFieldId !== null) {
        const target = definition.fields.find((item) => item.id === definition.emailFieldId);
        if (target?.type !== 'email') {
          context.addIssue({ code: 'custom', path: ['emailFieldId'], message: 'not_email_field' });
        }
      }
      if (largestSubmissionBytes(definition.fields) > intakeBodyLimitBytes) {
        context.addIssue({ code: 'custom', path: ['fields'], message: 'too_large' });
      }
    });
};

/** Lawful bases for processing under the Nigeria Data Protection Act 2023, section 25(1). */
export const lawfulBasis = z.enum([
  'consent',
  'contract',
  'legal_obligation',
  'vital_interests',
  'public_interest',
  'legitimate_interests',
]);
export type LawfulBasis = z.infer<typeof lawfulBasis>;

const httpsUrl = z
  .url({ protocol: /^https$/ })
  .max(2_048)
  .refine((value) => !/[\s<>"]/.test(value));
const retentionDays = z.number().int().min(1).max(3_650);

type RangeField = {
  type: string;
  minLength?: number | undefined;
  maxLength?: number;
  min?: number | undefined;
  max?: number | undefined;
  minSelected?: number | undefined;
  maxSelected?: number | undefined;
  options?: readonly unknown[];
};

const ordered = (low: number | undefined, high: number | undefined) =>
  low === undefined || high === undefined || low <= high;

/** Minimums are not above maximums, and choice counts fit the options there are. */
const rangesInOrder = (item: RangeField) => {
  if (item.type === 'short_text' || item.type === 'long_text') {
    return ordered(item.minLength, item.maxLength);
  }
  if (item.type === 'number') {
    return ordered(item.min, item.max);
  }
  if (item.type === 'multiple_choice') {
    const available = item.options?.length ?? 0;
    return (
      ordered(item.minSelected, item.maxSelected) &&
      (item.minSelected === undefined || available === 0 || item.minSelected <= available) &&
      (item.maxSelected === undefined || available === 0 || item.maxSelected <= available)
    );
  }
  return true;
};

type SizedField =
  | { type: 'short_text' | 'long_text'; maxLength: number }
  | { type: 'email' | 'phone' | 'number' }
  | { type: 'single_choice' | 'multiple_choice'; options: readonly unknown[] };

/** The most bytes a field's answer can take in a URL-encoded body, its name included. */
const largestAnswerBytes = (item: SizedField) => {
  const pair = (valueBytes: number) => identifierLength + 2 + valueBytes;
  switch (item.type) {
    case 'short_text':
    case 'long_text':
      return pair(item.maxLength * bytesPerCharacter);
    case 'email':
      return pair(254 * bytesPerCharacter);
    case 'phone':
      return pair(formLimits.phone * bytesPerCharacter);
    case 'number':
      return pair(formLimits.number * bytesPerCharacter);
    case 'single_choice':
      return pair(identifierLength);
    case 'multiple_choice':
      return item.options.length * pair(identifierLength);
  }
};

/** The largest body a submission to this form can need. Publishing requires it to fit. */
export const largestSubmissionBytes = (fields: readonly SizedField[]) =>
  fields.reduce((total, item) => total + largestAnswerBytes(item), intakeOverheadBytes);

/** Text that tells someone not to share sensitive data; the editor shows it beside fields. */
export const sensitiveDataGuidance =
  'Don’t ask for passwords, payment card details, government ID numbers, health information or other sensitive data.';

/** The settings of a field that an answer message can mention. */
type MessageField = {
  type: string;
  integer?: boolean | undefined;
  min?: number | undefined;
  max?: number | undefined;
  minSelected?: number | undefined;
  maxSelected?: number | undefined;
};

/**
 * What the server's answer codes mean for the person filling in the form. The hosted page and
 * the dashboard's preview both use these sentences.
 */
export const answerMessage = (field: MessageField, code: string) => {
  switch (code) {
    case 'required':
      return 'Answer this question.';
    case 'too_short':
      return 'This answer is too short.';
    case 'too_long':
      return 'This answer is too long.';
    case 'invalid_text':
      return 'Remove line breaks and special characters.';
    case 'invalid_email':
      return 'Enter an email address, such as name@example.com.';
    case 'invalid_phone':
      return 'Enter a phone number, such as +234 801 234 5678.';
    case 'invalid_number':
      return field.type === 'number' && field.integer ? 'Enter a whole number.' : 'Enter a number.';
    case 'too_small':
      return field.type === 'number' && field.min !== undefined
        ? `Enter ${field.min.toLocaleString('en')} or more.`
        : 'This number is too small.';
    case 'too_large':
      return field.type === 'number' && field.max !== undefined
        ? `Enter ${field.max.toLocaleString('en')} or less.`
        : 'This number is too large.';
    case 'invalid_option':
      return 'Choose one of the options.';
    case 'too_few':
      return field.type === 'multiple_choice' && field.minSelected !== undefined
        ? `Choose at least ${field.minSelected.toLocaleString('en')}.`
        : 'Choose more options.';
    case 'too_many':
      return field.type === 'multiple_choice' && field.maxSelected !== undefined
        ? `Choose no more than ${field.maxSelected.toLocaleString('en')}.`
        : 'Choose fewer options.';
    default:
      return 'Check this answer.';
  }
};

/** A complete form: what a published version contains, and what a test must answer. */
export const formDefinition = makeForm('publish');
/** A form as stored while editing. Text may be empty and choice fields may lack options. */
export const formDraft = makeForm('draft');
/** A draft as the editor sends it. */
export const formDraftInput = makeForm('input');

export const formField = formDefinition.shape.fields.element;
export type FormDefinition = z.infer<typeof formDefinition>;
export type FormDraft = z.infer<typeof formDraft>;
export type FormDraftInput = z.infer<typeof formDraftInput>;
export type FormField = z.infer<typeof formField>;
export type FormPrivacy = FormDefinition['privacy'];
export type FieldType = FormField['type'];

/** One thing to fix before a draft can be published, in words for the editor. */
export type FormProblem = { fieldId: string | null; message: string };

const fieldNames: Record<string, string> = {
  label: 'label',
  options: 'options',
  maxLength: 'maximum length',
  minLength: 'minimum length',
};
const formNames: Record<string, string> = {
  title: 'Add a title.',
  successMessage: 'Add a message to show after someone submits.',
  purpose: 'Say why you’re collecting this information.',
  lawfulBasis: 'Choose the lawful basis for collecting this information.',
  notice: 'Add a privacy notice.',
  wording: 'Add the wording for the marketing consent box.',
};

/** What stands between a draft and publishing, for the editor to list. */
export const publishProblems = (draft: FormDraft): FormProblem[] => {
  const result = formDefinition.safeParse(draft);
  if (result.success) {
    return [];
  }
  const seen = new Set<string>();
  const problems: FormProblem[] = [];
  for (const issue of result.error.issues) {
    const [area, index, key] = issue.path;
    let problem: FormProblem;
    if (area === 'fields' && typeof index === 'number') {
      const item = draft.fields[index];
      const name = typeof key === 'string' ? (fieldNames[key] ?? 'settings') : 'settings';
      problem = {
        fieldId: item?.id ?? null,
        message:
          issue.message === 'invalid_range'
            ? 'Check the minimum and maximum.'
            : `Check this field’s ${name}.`,
      };
    } else if (area === 'fields') {
      problem = {
        fieldId: null,
        message:
          issue.message === 'too_many_options'
            ? `Use at most ${formLimits.totalOptions} options across the form.`
            : 'Add at least one field.',
      };
    } else {
      const last = issue.path.at(-1);
      problem = {
        fieldId: null,
        message:
          (typeof last === 'string' && formNames[last]) ||
          (area === 'emailFieldId'
            ? 'Choose an email field to identify who responded.'
            : 'Check the form’s settings.'),
      };
    }
    const signature = `${problem.fieldId ?? ''}:${problem.message}`;
    if (!seen.has(signature)) {
      seen.add(signature);
      problems.push(problem);
    }
  }
  return problems;
};

/**
 * Product retention defaults (approved by the owner 2026-12-21), not statutory periods. A
 * workspace confirms or changes them, and a form may keep accepted responses for a different time.
 */
export const retentionDefaults = {
  acceptedDays: 365,
  spamDays: 30,
  testDays: 30,
  receiptDays: 7,
} as const;

/** Who is responsible for the data a workspace collects, shown to the people it collects from. */
export const privacyDetails = z.strictObject({
  controllerName: z.string().trim().min(1).max(200),
  privacyEmail: z.email().max(254),
  /** Null: every form links its own privacy policy. */
  privacyPolicyUrl: httpsUrl.nullable(),
});
/** How long each kind of response is kept. Changes apply to responses received afterwards. */
export const privacyRetention = z.strictObject({
  acceptedDays: retentionDays,
  spamDays: z.number().int().min(1).max(90),
  testDays: z.number().int().min(1).max(90),
});
/** Each part is absent until an owner first saves it. */
export const workspacePrivacy = z.strictObject({
  ...privacyDetails.partial().shape,
  retention: privacyRetention.optional(),
});
export type WorkspacePrivacy = z.infer<typeof workspacePrivacy>;
export type PrivacyDetails = z.infer<typeof privacyDetails>;
export type PrivacyRetention = z.infer<typeof privacyRetention>;

/**
 * A hold Nithly support has placed on a workspace's real data collection: under review, a review
 * rejected, or suspended. Only support sets or clears one; it always wins over requirements.
 */
export const collectionHold = z.enum(['review', 'rejected', 'suspended']);
export type CollectionHold = z.infer<typeof collectionHold>;

/**
 * What stands between a published form and real responses, besides the form and its website, in
 * order of precedence: a support hold first, then the agreements, then the privacy details.
 */
export const collectionBlocker = z.enum([
  'suspended',
  'review_rejected',
  'under_review',
  'agreements_unavailable',
  'agreements_not_accepted',
  'controller_missing',
  'contact_missing',
  'policy_missing',
  'retention_unconfirmed',
]);
export type CollectionBlocker = z.infer<typeof collectionBlocker>;
export const collectionReadiness = z.strictObject({
  ready: z.boolean(),
  blockers: z.array(collectionBlocker),
});
export type CollectionReadiness = z.infer<typeof collectionReadiness>;

/** A workspace's standing beyond its privacy details, as the server reads it. */
export type CollectionState = {
  hold: CollectionHold | null;
  /** Whether the workspace has ever accepted Nithly's Terms and processing agreement. */
  agreementsAccepted: boolean;
  /** Whether Nithly has published agreements to accept (their versions are configured). */
  agreementsPublished: boolean;
};

const holdBlockers: Record<CollectionHold, CollectionBlocker> = {
  suspended: 'suspended',
  rejected: 'review_rejected',
  review: 'under_review',
};

/**
 * The one definition of collection eligibility: no blockers, no real responses refused. A later
 * version of the agreements never adds a blocker once any version was accepted. The policy link
 * may come from the form instead of the workspace.
 */
export const collectionBlockers = (
  privacy: WorkspacePrivacy | null | undefined,
  state: CollectionState,
  formPolicyUrl: string | null = null,
): CollectionBlocker[] => [
  ...(state.hold ? [holdBlockers[state.hold]] : []),
  ...(state.agreementsAccepted
    ? []
    : ([
        state.agreementsPublished ? 'agreements_not_accepted' : 'agreements_unavailable',
      ] as const)),
  ...(privacy?.controllerName ? [] : (['controller_missing'] as const)),
  ...(privacy?.privacyEmail ? [] : (['contact_missing'] as const)),
  ...(privacy?.privacyPolicyUrl || formPolicyUrl ? [] : (['policy_missing'] as const)),
  ...(privacy?.retention ? [] : (['retention_unconfirmed'] as const)),
];
