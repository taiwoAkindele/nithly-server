import { z } from 'zod';
import { type FormDefinition, formLimits, fieldId, newRef } from './forms.js';
import { attributionModel, periodFields, periodRules } from './periods.js';

/**
 * Contacts: the people a business is in touch with, one per email address in a workspace. Kept
 * apart from form responses, which are the record of what was sent, and from analytics.
 */

/**
 * What a contact can hold besides its email. The one list everything else reads: form mapping,
 * editing, search, import and export. Custom properties later join it as entries of a workspace.
 */
export const contactPropertyList = [
  { key: 'fullName', label: 'Full name', from: 'short_text' },
  { key: 'firstName', label: 'First name', from: 'short_text' },
  { key: 'lastName', label: 'Last name', from: 'short_text' },
  { key: 'phone', label: 'Phone number', from: 'phone' },
  { key: 'company', label: 'Company', from: 'short_text' },
  { key: 'jobTitle', label: 'Job title', from: 'short_text' },
] as const;
export const contactPropertyKeys = [
  'fullName',
  'firstName',
  'lastName',
  'phone',
  'company',
  'jobTitle',
] as const satisfies readonly (typeof contactPropertyList)[number]['key'][];
export const contactProperty = z.enum(contactPropertyKeys);
export type ContactProperty = z.infer<typeof contactProperty>;

export const contactLimits = {
  value: formLimits.shortText,
  tags: 50,
  workspaceTags: 500,
  tagName: 40,
  note: 5_000,
  consentNote: 500,
  views: 50,
  viewName: 60,
  bulk: 100,
  /** Contacts past this many can't be paged to; filter or search instead. */
  depth: 10_000,
  /** Totals stop counting here. */
  total: 10_000,
  exportRows: 10_000,
  importRows: 10_000,
  importColumns: 60,
  importBytes: 5 * 1024 * 1024,
  importCell: 1_000,
  /** How long a deleted contact can be restored. */
  recoveryDays: 30,
} as const;

const id = z.uuid();
const instant = z.iso.datetime();
const contactEmail = z.email().max(254).trim().toLowerCase();
/** One line of text. Empty clears the value. */
const value = z
  .string()
  .trim()
  .max(contactLimits.value)
  // eslint-disable-next-line no-control-regex
  .refine((text) => !/[\u0000-\u001f\u007f]/.test(text));
export const contactPhonePattern = /^\+?[0-9 ().-]+$/u;
/** The digits a phone number needs, as forms require. */
export const isPhone = (text: string) => {
  const digits = text.replace(/\D/gu, '').length;
  return contactPhonePattern.test(text) && digits >= 5 && digits <= 15;
};
const phone = value.refine((text) => text === '' || isPhone(text));

export const contactValues = z.strictObject({
  fullName: value.optional(),
  firstName: value.optional(),
  lastName: value.optional(),
  phone: phone.optional(),
  company: value.optional(),
  jobTitle: value.optional(),
});
export type ContactValues = z.infer<typeof contactValues>;

/**
 * Which contact property each question fills, kept beside a form's definition rather than in it,
 * so a server that doesn't know it still reads the form. The email that identifies the person
 * keeps its own setting (`emailFieldId`).
 */
export const contactMapping = z.record(fieldId, contactProperty);
export const contactMappingInput = z.record(z.union([fieldId, newRef]), contactProperty);
export type ContactMapping = z.infer<typeof contactMapping>;

/** Questions that can fill a property, by type. Labels are never used to guess. */
export const canFill = (property: ContactProperty, fieldType: string) =>
  contactPropertyList.find(({ key }) => key === property)?.from === fieldType;

type MappingProblem = { fieldId: string | null; message: string };
/** What a mapping gets wrong, by question; empty when it can be used. */
export const mappingProblems = (
  mapping: Readonly<Record<string, ContactProperty>>,
  fields: readonly { id: string; type: string }[],
) => {
  const seen = new Set<ContactProperty>();
  return Object.entries(mapping).flatMap(([key, property]): MappingProblem[] => {
    const field = fields.find((item) => item.id === key);
    const label = contactPropertyList.find((item) => item.key === property)?.label ?? property;
    if (!field) {
      return [{ fieldId: null, message: 'A contact detail points to a question that’s gone.' }];
    }
    if (!canFill(property, field.type)) {
      return [{ fieldId: key, message: `${label} can’t come from this type of question.` }];
    }
    if (seen.has(property)) {
      return [{ fieldId: key, message: `Another question already saves to ${label}.` }];
    }
    seen.add(property);
    return [];
  });
};

/**
 * The mapping in force: the form's own, or, where it was never set, the only thing a type alone
 * says for certain: a single phone question holds the person's phone number.
 */
export const effectiveMapping = (
  definition: Pick<FormDefinition, 'fields'>,
  mapping: ContactMapping | undefined,
): ContactMapping => {
  if (mapping) {
    return mapping;
  }
  const phones = definition.fields.filter(({ type }) => type === 'phone');
  return phones.length === 1 && phones[0] ? { [phones[0].id]: 'phone' } : {};
};

export const contactStatuses = ['new', 'contacted', 'qualified', 'customer', 'not_a_fit'] as const;
export const contactStatus = z.enum(contactStatuses);
export type ContactStatus = z.infer<typeof contactStatus>;
export const contactOrigin = z.enum(['form', 'manual', 'import']);
export const marketingStatus = z.enum(['subscribed', 'unsubscribed', 'not_set']);
export const contactChannel = z.enum([
  'paid',
  'email',
  'campaign',
  'search',
  'social',
  'referral',
  'direct',
  'unknown',
]);

export const contactPerson = z.strictObject({
  id,
  name: z.string().min(1).nullable(),
  email: z.email(),
});
export const contactTag = z.strictObject({ id, name: z.string() });
/** Where one response came from. Null, wherever it appears: no source was recorded. */
export const contactSource = z.strictObject({
  at: instant,
  channel: contactChannel,
  source: z.string().nullable(),
  medium: z.string().nullable(),
  campaign: z.string().nullable(),
  referrerHost: z.string().nullable(),
});

export const contactRow = z.strictObject({
  id,
  /** The best name there is: a name, or else the email or phone number. */
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  company: z.string().nullable(),
  jobTitle: z.string().nullable(),
  status: contactStatus,
  owner: contactPerson.nullable(),
  tags: z.array(contactTag).max(contactLimits.tags),
  origin: contactOrigin,
  originalSource: contactSource.nullable(),
  latestSource: contactSource.nullable(),
  marketing: marketingStatus,
  submissionCount: z.number().int().nonnegative(),
  createdAt: instant,
  lastActivityAt: instant,
  restricted: z.boolean(),
  /** For a deleted contact: when it goes for good. */
  purgeAt: instant.nullable(),
});

/** Where a value came from. The response is named only to people who may read responses. */
export const contactProvenance = z.strictObject({
  by: z.enum(['response', 'member', 'import']),
  at: instant,
  form: z.strictObject({ id, name: z.string() }).nullable(),
  submissionId: id.nullable(),
  /** The response it came from no longer exists. */
  responseDeleted: z.boolean(),
  person: contactPerson.nullable(),
});
export const contactValueView = z.strictObject({
  value: z.string(),
  provenance: contactProvenance,
});
/** One entry for each property that has a value, or a suggestion. */
const byProperty = <Item extends z.ZodType>(item: Item) =>
  z.strictObject({
    fullName: item.optional(),
    firstName: item.optional(),
    lastName: item.optional(),
    phone: item.optional(),
    company: item.optional(),
    jobTitle: item.optional(),
  });
export const contactMarketing = z.strictObject({
  status: marketingStatus,
  at: instant.nullable(),
  /** Who said so: the person on a form, or the business recording it. */
  by: z.enum(['form', 'member', 'import']).nullable(),
  /** The wording agreed to on a form, or the note a team member gave. */
  evidence: z.string().nullable(),
  form: z.strictObject({ id, name: z.string() }).nullable(),
  /** They unsubscribed, then a form opted this address in. Someone should confirm it. */
  reviewNeeded: z.boolean(),
});
export const contactDetail = contactRow.omit({ marketing: true }).extend({
  /** Changes when a team member edits its details; edits send it back. */
  revision: z.number().int().nonnegative(),
  values: byProperty(contactValueView),
  /** A newer response gave something different from what the team entered. */
  suggestions: byProperty(contactValueView),
  createdBy: contactPerson.nullable(),
  createdForm: z.strictObject({ id, name: z.string() }).nullable(),
  marketing: contactMarketing,
  deleted: z.boolean(),
});

export const contactFilters = z.strictObject({
  status: z.array(contactStatus).max(contactStatuses.length).optional(),
  /** Someone's ID, `me`, or `none` for contacts nobody owns. */
  owner: z.union([id, z.enum(['me', 'none'])]).optional(),
  /** Contacts with every one of these. */
  tagIds: z.array(id).max(20).optional(),
  websiteId: id.optional(),
  formId: id.optional(),
  origin: contactOrigin.optional(),
  originalChannel: contactChannel.optional(),
  latestChannel: contactChannel.optional(),
  /** A campaign name, as its links carry it, in either source. */
  campaign: z.string().trim().min(1).max(100).optional(),
  marketing: marketingStatus.optional(),
  createdWithinDays: z.number().int().min(1).max(3_650).optional(),
  activeWithinDays: z.number().int().min(1).max(3_650).optional(),
  inactiveForDays: z.number().int().min(1).max(3_650).optional(),
});
/**
 * People who responded through one campaign, exactly as the campaign counts them: under one
 * model, in one period (or ever, with none), and new to the business or known already. Needs
 * `campaigns.read` too, so it isn't part of the filters a shared view can hold.
 */
export const contactCampaign = z
  .strictObject({
    id,
    model: attributionModel.default('converting'),
    ...periodFields,
    /** `existing` leaves out anyone the campaign also gained in the period. */
    contact: z.enum(['new', 'existing']).optional(),
  })
  .superRefine(periodRules);
export type ContactCampaign = z.infer<typeof contactCampaign>;
export const contactSort = z.enum(['lastActivityAt', 'createdAt', 'name']);
export const contactDirection = z.enum(['asc', 'desc']);
/** Sent in a body: the search text can be personal data, so it never travels in an address. */
export const contactSearch = z.strictObject({
  q: z.string().trim().max(100).default(''),
  filters: contactFilters.default({}),
  campaign: contactCampaign.optional(),
  deleted: z.boolean().default(false),
  sort: contactSort.default('lastActivityAt'),
  direction: contactDirection.default('desc'),
  page: z.number().int().min(1).max(500).default(1),
  pageSize: z.union([z.literal(20), z.literal(50), z.literal(100)]).default(20),
});
export const contactPage = z.strictObject({
  items: z.array(contactRow).max(100),
  total: z.number().int().nonnegative(),
  /** There are more than `total`: counting stopped there. */
  more: z.boolean(),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
});

export const createContact = z.strictObject({
  email: contactEmail.nullable().default(null),
  values: contactValues.default({}),
  status: contactStatus.default('new'),
  tagIds: z.array(id).max(contactLimits.tags).default([]),
  /** A response without an email to make the contact from. It then belongs to the contact. */
  submissionId: id.optional(),
  operationId: id,
});
/** Only what changes. Email and values need the revision they were read at. */
export const updateContact = z
  .strictObject({
    revision: z.number().int().nonnegative().optional(),
    email: contactEmail.nullable().optional(),
    values: contactValues.optional(),
    status: contactStatus.optional(),
    tagIds: z.array(id).max(contactLimits.tags).optional(),
  })
  .refine(
    ({ revision, email, values }) =>
      revision !== undefined || (email === undefined && values === undefined),
    { path: ['revision'] },
  );
export const assignContact = z.strictObject({ ownerId: id.nullable() });
export const resolveSuggestion = z.strictObject({ use: z.boolean() });
/** The business records what the person told it, and how it knows. */
export const setContactMarketing = z.strictObject({
  status: z.enum(['subscribed', 'unsubscribed']),
  note: z.string().trim().max(contactLimits.consentNote).default(''),
});
export const eraseContact = z.strictObject({ confirm: z.string().trim().max(500) });
export const contactErased = z.strictObject({ responses: z.number().int().nonnegative() });
export const contactRef = z.strictObject({ id });
export const responseContact = z.strictObject({
  contact: z.strictObject({ id, name: z.string() }).nullable(),
});

export const contactNoteInput = z.strictObject({
  text: z
    .string()
    .trim()
    .min(1)
    .max(contactLimits.note)
    // eslint-disable-next-line no-control-regex
    .refine((text) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)),
});
export const contactActivityType = z.enum([
  'response',
  'note',
  'created',
  'imported',
  'edited',
  'status_changed',
  'assigned',
  'tags_changed',
  'marketing_changed',
  'restricted',
  'unrestricted',
  'deleted',
  'restored',
]);
export const contactActivity = z.strictObject({
  id: z.string(),
  type: contactActivityType,
  at: instant,
  /** Who did it; null for the person themselves, or for Nithly. */
  actor: contactPerson.nullable(),
  /** A response: its form, and the response itself for people who may read responses. */
  form: z.strictObject({ id, name: z.string() }).nullable(),
  submissionId: id.nullable(),
  responseDeleted: z.boolean(),
  source: contactSource.nullable(),
  /** The campaign its response came through, for people who can see campaigns. */
  campaign: z.strictObject({ id, name: z.string() }).nullable(),
  note: z
    .strictObject({ id, text: z.string(), editedAt: instant.nullable(), mine: z.boolean() })
    .nullable(),
  /** What changed, by name: property keys, tag names, or a status. Never a previous value. */
  changes: z.array(z.string()).max(contactLimits.tags * 2),
  /** For `assigned`: who it was given to; null when unassigned. */
  assignee: contactPerson.nullable(),
});
export const contactActivityQuery = z.strictObject({ cursor: z.string().max(200).optional() });
export const contactActivityPage = z.strictObject({
  items: z.array(contactActivity).max(50),
  next: z.string().nullable(),
});

const ids = z.array(id).min(1).max(contactLimits.bulk);
export const bulkContacts = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('tag'), ids, tagIds: z.array(id).min(1).max(20) }),
  z.strictObject({ action: z.literal('untag'), ids, tagIds: z.array(id).min(1).max(20) }),
  z.strictObject({ action: z.literal('status'), ids, status: contactStatus }),
  z.strictObject({ action: z.literal('assign'), ids, ownerId: id.nullable() }),
  z.strictObject({ action: z.literal('delete'), ids }),
  z.strictObject({ action: z.literal('restore'), ids }),
]);
export const bulkResult = z.strictObject({
  changed: z.number().int().nonnegative(),
  /** Already so, restricted, or gone. */
  skipped: z.number().int().nonnegative(),
});

export const contactTagName = z.string().trim().min(1).max(contactLimits.tagName);
export const contactTagInput = z.strictObject({ name: contactTagName });
export const contactColumn = z.enum([
  'email',
  'phone',
  'company',
  'jobTitle',
  'status',
  'owner',
  'tags',
  'originalSource',
  'latestSource',
  'marketing',
  'submissionCount',
  'createdAt',
  'lastActivityAt',
]);
export const contactViewInput = z.strictObject({
  name: z.string().trim().min(1).max(contactLimits.viewName),
  shared: z.boolean(),
  filters: contactFilters,
  sort: contactSort,
  direction: contactDirection,
  columns: z.array(contactColumn).max(13),
});
export const contactView = contactViewInput.extend({ id, mine: z.boolean() });
/** Everything the list needs to offer its filters, in one request. */
export const contactOptions = z.strictObject({
  /** Members who can see contacts, so can own them. */
  people: z.array(contactPerson).max(1_000),
  tags: z.array(contactTag).max(contactLimits.workspaceTags),
  forms: z.array(z.strictObject({ id, name: z.string() })).max(1_000),
  websites: z.array(z.strictObject({ id, name: z.string() })).max(1_000),
  views: z.array(contactView).max(contactLimits.views * 2),
});

/** What to export: the contacts chosen, or those a search finds. */
export const contactExportRequest = z.union([
  z.strictObject({ ids: z.array(id).min(1).max(contactLimits.bulk) }),
  contactSearch.pick({ q: true, filters: true, campaign: true, sort: true, direction: true }),
]);

/** What a column of an imported file holds. */
export const importTarget = z.enum(['email', ...contactPropertyKeys, 'tags']);
export const importState = z.enum(['uploaded', 'checked', 'running', 'finished', 'failed']);
export const importProblem = z.enum([
  'no_identity',
  'invalid_email',
  'invalid_phone',
  'too_long',
  'repeated',
  'restricted',
  'tag_limit',
]);
export const importOptions = z.strictObject({
  /** The column number each target reads from, counted from 0. */
  mapping: z.partialRecord(importTarget, z.number().int().min(0).max(contactLimits.importColumns)),
  /** For people already in contacts: only fill what's empty, or replace it. */
  existing: z.enum(['fill', 'update']),
  tagIds: z.array(id).max(20),
  /** Recorded for every row, with how the business knows. Never resubscribes anyone. */
  marketing: z
    .strictObject({
      status: z.enum(['subscribed', 'unsubscribed']),
      note: z.string().trim().min(1).max(contactLimits.consentNote),
    })
    .nullable(),
});
export const importCounts = z.strictObject({
  created: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
});
export const contactImport = z.strictObject({
  id,
  state: importState,
  rows: z.number().int().nonnegative(),
  columns: z
    .array(z.strictObject({ heading: z.string(), samples: z.array(z.string()).max(3) }))
    .max(contactLimits.importColumns),
  /** The saved choices, or what the headings suggest until they're saved. */
  options: importOptions,
  /** Before it runs, what would happen; afterwards, what did. */
  counts: importCounts.nullable(),
  /** Why rows are skipped, most common first. */
  problems: z.array(z.strictObject({ problem: importProblem, rows: z.number().int().positive() })),
  processed: z.number().int().nonnegative(),
  /** Rows with no email: importing the same file again would add them again. */
  withoutEmail: z.number().int().nonnegative(),
  createdAt: instant,
  createdBy: contactPerson.nullable(),
  finishedAt: instant.nullable(),
});
export const contactImports = z.array(contactImport).max(10);

/** Days without activity after which contacts are deleted; null keeps them until deleted. */
export const contactRetentionDays = z.number().int().min(30).max(3_650).nullable();
/** A contact in a personal data search. */
export const personContact = z.strictObject({
  id,
  name: z.string(),
  marketing: marketingStatus,
  restricted: z.boolean(),
  deleted: z.boolean(),
  notes: z.number().int().nonnegative(),
});

export type ContactFilters = z.infer<typeof contactFilters>;
export type ContactRow = z.infer<typeof contactRow>;
export type ContactDetail = z.infer<typeof contactDetail>;
export type ContactPage = z.infer<typeof contactPage>;
export type ContactSearch = z.infer<typeof contactSearch>;
export type ContactActivity = z.infer<typeof contactActivity>;
export type ContactActivityPage = z.infer<typeof contactActivityPage>;
export type ContactOptions = z.infer<typeof contactOptions>;
export type ContactSource = z.infer<typeof contactSource>;
export type ContactView = z.infer<typeof contactView>;
export type ContactViewInput = z.infer<typeof contactViewInput>;
export type ContactImport = z.infer<typeof contactImport>;
export type ImportOptions = z.infer<typeof importOptions>;
export type ImportTarget = z.infer<typeof importTarget>;
export type ImportProblem = z.infer<typeof importProblem>;
export type PersonContact = z.infer<typeof personContact>;
