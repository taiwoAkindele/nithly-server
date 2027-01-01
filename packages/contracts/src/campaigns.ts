import { z } from 'zod';
import { amountLimit, currency, currencyCode } from './money.js';
import {
  attributionModel,
  availability,
  periodFields,
  periodRules,
  visitAvailability,
  visitGaps,
} from './periods.js';

/**
 * Campaigns: a promotion a business plans, shares and follows. A campaign counts nothing itself:
 * its results are the conversions, visits and contacts Nithly already records, found by the
 * campaign names (`utm_campaign`) that belong to it.
 */
export const campaignLimits = {
  name: 120,
  description: 2_000,
  audience: 500,
  goals: 20,
  goalForms: 50,
  goalLabel: 60,
  goalTarget: 1_000_000_000,
  linkName: 80,
  url: 2_000,
  tag: 100,
  /** Campaign names (`utm_campaign`) one campaign can have. */
  names: 50,
  links: 500,
  assets: 100,
  /** Names looked up in one preview. */
  previewNames: 20,
  /** Rows of one breakdown. The rest are summed, never dropped. */
  rows: 100,
  expenseText: 200,
  exportRows: 5_000,
} as const;

const id = z.uuid();
const instant = z.iso.datetime();
const date = z.iso.date();
const count = z.number().int().nonnegative();
const amount = z.number().int().min(0).max(amountLimit);
const revision = z.number().int().nonnegative();
const person = z.strictObject({ id, name: z.string().min(1).nullable(), email: z.email() });
const reference = z.strictObject({ id, name: z.string() });
/** Text people write for themselves: lines are kept, other control characters refused. */
const text = (limit: number) =>
  z
    .string()
    .trim()
    .max(limit)
    // eslint-disable-next-line no-control-regex
    .refine((value) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value));
const pageQuery = {
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
};
const pageOf = <Row extends z.ZodType>(row: Row) =>
  z.strictObject({
    items: z.array(row).max(100),
    total: count,
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
  });

/** The aim, in words. It isn't measured: goals are. */
export const campaignObjective = z.enum([
  'awareness',
  'leads',
  'sales',
  'event',
  'retention',
  'other',
]);
/**
 * Worked out from stored times when read. The first that applies: archived; draft (never
 * started); ended (someone ended it, or its last day has passed); scheduled (its first day is
 * still to come); active. It never changes what is counted.
 */
export const campaignState = z.enum(['draft', 'scheduled', 'active', 'ended', 'archived']);
export const campaignGoalMetric = z.enum(['visits', 'conversions', 'new_contacts']);
export const campaignGoal = z.strictObject({
  metric: campaignGoalMetric,
  target: z.number().int().min(1).max(campaignLimits.goalTarget),
  /** What the business calls it, such as "Demo requests". Empty: the metric's own name. */
  label: text(campaignLimits.goalLabel).default(''),
  /** For conversions: only from these forms. Empty: every form. */
  formIds: z.array(id).max(campaignLimits.goalForms).default([]),
});
const goals = z
  .array(campaignGoal)
  .max(campaignLimits.goals)
  .refine(
    (list) => list.every(({ metric, formIds }) => metric === 'conversions' || !formIds.length),
    {
      message: 'Only a conversions goal can choose forms.',
    },
  );

const details = {
  name: text(campaignLimits.name).min(1),
  description: text(campaignLimits.description),
  objective: campaignObjective.nullable(),
  audience: text(campaignLimits.audience),
  ownerId: id.nullable(),
  startsOn: date.nullable(),
  endsOn: date.nullable(),
  goals,
};
const datesInOrder = (
  {
    startsOn,
    endsOn,
  }: { startsOn?: string | null | undefined; endsOn?: string | null | undefined },
  context: z.RefinementCtx,
) => {
  if (startsOn && endsOn && startsOn > endsOn) {
    context.addIssue({
      code: 'custom',
      message: 'The end date is before the start date.',
      path: ['endsOn'],
    });
  }
};
export const campaignBudgetInput = z.strictObject({
  amount: amount.nullable(),
  /** Needed while neither the campaign nor the workspace has one. */
  currency: currencyCode.optional(),
});
export const createCampaign = z
  .strictObject({
    name: details.name,
    description: details.description.default(''),
    objective: details.objective.default(null),
    audience: details.audience.default(''),
    ownerId: details.ownerId.default(null),
    startsOn: details.startsOn.default(null),
    endsOn: details.endsOn.default(null),
    goals: details.goals.default([]),
    /** Only from people who may change budgets. */
    budget: campaignBudgetInput.optional(),
    operationId: id,
  })
  .superRefine(datesInOrder);
/** Only what changes. The budget isn't here: it has its own permission and route. */
export const updateCampaign = z
  .strictObject({
    revision,
    name: details.name.optional(),
    description: details.description.optional(),
    objective: details.objective.optional(),
    audience: details.audience.optional(),
    ownerId: details.ownerId.optional(),
    startsOn: details.startsOn.optional(),
    endsOn: details.endsOn.optional(),
    goals: details.goals.optional(),
  })
  .superRefine(datesInOrder);
export const saveCampaignBudget = campaignBudgetInput.extend({ revision });

export const campaignResults = z.strictObject({
  /** Consented visits that arrived with one of the campaign's names. */
  visits: count,
  /** Accepted responses credited to it. */
  conversions: count,
  /** People whose first response made their contact, and came from it. */
  newContacts: count,
});
/** Tracked visits: the rate is `converted` ÷ `measured`, never responses ÷ visits. */
const visitConversion = z.strictObject({ measured: count, converted: count });
/** How far each result can be relied on. */
export const resultsAvailability = z.strictObject({
  ...visitAvailability,
  conversions: availability,
  newContacts: availability,
});
export const campaignMoney = z.strictObject({
  /** Null until the first amount is recorded. */
  currency: currency.nullable(),
  /** In the currency's smallest unit, like every amount. */
  budget: amount.nullable(),
  /** Every expense, whatever its date. */
  spent: count,
  /** Budget less spent; negative once overspent. Null without a budget. */
  remaining: z.number().int().nullable(),
});
export const campaignRow = z.strictObject({
  id,
  name: z.string(),
  state: campaignState,
  objective: campaignObjective.nullable(),
  owner: person.nullable(),
  startsOn: date.nullable(),
  endsOn: date.nullable(),
  createdAt: instant,
  updatedAt: instant,
  /** All time, by the visit each response was sent in. */
  results: campaignResults,
  conversion: visitConversion,
  availability: resultsAvailability,
  /** Null for people who can't see budgets. */
  money: campaignMoney.nullable(),
});
export const campaignName = z.strictObject({
  id,
  /** As Nithly records it: cleaned and in lower case. */
  name: z.string(),
  claimedAt: instant,
  /** A tracking link uses it, so it can't be removed. */
  linked: z.boolean(),
});
export const campaignDetail = campaignRow
  .omit({ results: true, conversion: true, availability: true })
  .extend({
    revision,
    description: z.string(),
    audience: z.string(),
    goals: z.array(campaignGoal),
    startedAt: instant.nullable(),
    endedAt: instant.nullable(),
    archivedAt: instant.nullable(),
    createdBy: person.nullable(),
    updatedBy: person.nullable(),
    names: z.array(campaignName),
  });

const campaignFilterFields = {
  q: z.string().trim().max(100).default(''),
  /** `current`: everything that isn't archived. */
  state: z.union([campaignState, z.enum(['current', 'all'])]).default('current'),
  owner: z.union([id, z.enum(['me', 'none'])]).optional(),
  /** Campaigns whose dates touch this period. One without dates never matches. */
  from: date.optional(),
  to: date.optional(),
  sort: z.enum(['name', 'createdAt', 'updatedAt', 'startsOn']).default('createdAt'),
  direction: z.enum(['asc', 'desc']).default('desc'),
};
export const campaignPageQuery = z.strictObject({ ...campaignFilterFields, ...pageQuery });
export const campaignPage = pageOf(campaignRow);
/** The campaigns a list finds, as a CSV download. */
export const campaignExportRequest = z.strictObject(campaignFilterFields);

/** What forms and lists offer to choose from, in one request. */
export const campaignOptions = z.strictObject({
  /** Members who can see campaigns, so can own one. */
  people: z.array(person).max(1_000),
  /** Published forms, with the address of their own page where this server has one. */
  forms: z.array(z.strictObject({ id, name: z.string(), url: z.url().nullable() })).max(1_000),
  /** Websites, with the host names a tracking link may lead to. */
  websites: z
    .array(z.strictObject({ id, name: z.string(), hostnames: z.array(z.string()) }))
    .max(1_000),
  /** The workspace's currency, or null until someone chooses it. */
  currency: currency.nullable(),
});

/**
 * Where a link is shared, with the `utm_source` and `utm_medium` each one suggests. A channel is
 * how people think of it; the tags are what Nithly records and matches.
 */
export const campaignChannelList = [
  {
    key: 'whatsapp',
    label: 'WhatsApp',
    source: 'whatsapp',
    organic: 'social',
    paid: 'paid_social',
  },
  {
    key: 'instagram',
    label: 'Instagram',
    source: 'instagram',
    organic: 'social',
    paid: 'paid_social',
  },
  {
    key: 'facebook',
    label: 'Facebook',
    source: 'facebook',
    organic: 'social',
    paid: 'paid_social',
  },
  { key: 'tiktok', label: 'TikTok', source: 'tiktok', organic: 'social', paid: 'paid_social' },
  { key: 'x', label: 'X', source: 'x', organic: 'social', paid: 'paid_social' },
  {
    key: 'linkedin',
    label: 'LinkedIn',
    source: 'linkedin',
    organic: 'social',
    paid: 'paid_social',
  },
  { key: 'youtube', label: 'YouTube', source: 'youtube', organic: 'video', paid: 'paid_social' },
  { key: 'google', label: 'Google', source: 'google', organic: 'organic', paid: 'cpc' },
  { key: 'email', label: 'Email', source: 'email', organic: 'email', paid: 'email' },
  { key: 'sms', label: 'SMS', source: 'sms', organic: 'sms', paid: 'sms' },
  { key: 'print', label: 'Print and QR codes', source: 'print', organic: 'offline', paid: 'paid' },
  { key: 'partner', label: 'Partner', source: 'partner', organic: 'referral', paid: 'paid' },
  { key: 'other', label: 'Other', source: '', organic: '', paid: 'paid' },
] as const;
export const campaignChannel = z.enum(
  campaignChannelList.map(({ key }) => key) as [
    (typeof campaignChannelList)[number]['key'],
    ...(typeof campaignChannelList)[number]['key'][],
  ],
);
const tag = z.string().trim().toLowerCase().min(1).max(campaignLimits.tag);
/** The five tags that tell a link apart. They never change, and no two links share a set. */
export const linkTags = z.strictObject({
  source: z.string(),
  medium: z.string(),
  campaign: z.string(),
  content: z.string().nullable(),
  term: z.string().nullable(),
});
export const linkDestination = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('page'), url: z.url().max(campaignLimits.url) }),
  z.strictObject({ type: z.literal('form'), formId: id }),
]);
export const createTrackingLink = z.strictObject({
  campaignId: id,
  name: text(campaignLimits.linkName).min(1),
  destination: linkDestination,
  channel: campaignChannel,
  paid: z.boolean(),
  tags: z.strictObject({
    source: tag,
    medium: tag,
    /** Omitted: the campaign's first name, or one made from the campaign's own name. */
    campaign: tag.optional(),
    content: tag.nullable().default(null),
    term: tag.nullable().default(null),
  }),
  operationId: id,
});
/** What people see, never where the link leads or how it is counted. */
export const updateTrackingLink = z.strictObject({
  name: text(campaignLimits.linkName).min(1).optional(),
  archived: z.boolean().optional(),
});
export const trackingLink = z.strictObject({
  id,
  campaign: reference,
  name: z.string(),
  channel: campaignChannel,
  paid: z.boolean(),
  tags: linkTags,
  destination: z.strictObject({
    type: z.enum(['page', 'form']),
    /** Without tags. Null for a form while this server has no public address. */
    url: z.string().nullable(),
    form: reference.nullable(),
  }),
  /** The address to share, tags included. */
  url: z.string().nullable(),
  createdAt: instant,
  archivedAt: instant.nullable(),
});
export const trackingLinkRow = trackingLink.extend({
  /** All time, by the visit each response was sent in. */
  results: campaignResults,
  conversion: visitConversion,
  availability: resultsAvailability,
});
export const trackingLinkPageQuery = z.strictObject({
  q: z.string().trim().max(100).default(''),
  campaignId: id.optional(),
  channel: campaignChannel.optional(),
  state: z.enum(['active', 'archived', 'all']).default('active'),
  sort: z.enum(['name', 'createdAt']).default('createdAt'),
  direction: z.enum(['asc', 'desc']).default('desc'),
  ...pageQuery,
});
export const trackingLinkPage = pageOf(trackingLinkRow);

/** A name seen in recorded visits or responses that belongs to no campaign. */
const seenName = z.strictObject({
  name: z.string(),
  results: campaignResults,
  /** The first and last days it was seen, in the reporting time zone. */
  firstSeen: date.nullable(),
  lastSeen: date.nullable(),
});
export const unclaimedNamesQuery = z.strictObject({ q: z.string().trim().max(100).default('') });
export const unclaimedNames = z.strictObject({
  items: z.array(seenName).max(campaignLimits.rows),
  /** There are more: search to find them. */
  more: z.boolean(),
});
export const previewCampaignNames = z.strictObject({
  names: z.array(z.string().trim().min(1).max(200)).min(1).max(campaignLimits.previewNames),
});
export const campaignNamesPreview = z.strictObject({
  items: z.array(
    seenName.extend({
      /** What was asked, before cleaning. */
      given: z.string(),
      /** Why it can't be added: Nithly never records such a name, or it's taken. */
      problem: z.enum(['unusable', 'claimed']).nullable(),
      claimedBy: reference.nullable(),
    }),
  ),
});
export const claimCampaignName = z.strictObject({ name: z.string().trim().min(1).max(200) });

export const campaignAssetType = z.enum(['form', 'page']);
export const addCampaignAsset = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('form'), formId: id }),
  z.strictObject({
    type: z.literal('page'),
    websiteId: id,
    path: z.string().trim().min(1).max(200),
  }),
]);
export const campaignAsset = z.strictObject({
  id,
  type: campaignAssetType,
  /** A form's name, or a page's path. */
  label: z.string(),
  website: reference.nullable(),
  /** For a form: open it from here. */
  formId: id.nullable(),
  /** The form was archived, or its website was. */
  archived: z.boolean(),
  /** What the two counts below are: responses to a form, or visits that began on a page. */
  unit: z.enum(['conversions', 'visits']),
  /** Everything it received in the period, from anywhere. */
  all: count,
  /** The part credited to this campaign. Adding an asset never changes it. */
  fromCampaign: count,
  /** Of both counts. */
  availability,
  addedAt: instant,
});
export const campaignAssets = z.array(campaignAsset);
/** `ref` is a form's ID, or a website's ID, a colon and the path. */
export const assetCampaignsQuery = z.strictObject({
  type: campaignAssetType,
  ref: z.string().min(1).max(300),
});
export const assetCampaigns = z.strictObject({
  items: z
    .array(z.strictObject({ assetId: id, campaign: reference, state: campaignState }))
    .max(campaignLimits.rows),
});

/** A period as reports take it, or everything recorded (`all=true`). */
const performancePeriod = { ...periodFields, all: z.enum(['true']).optional() };
export const campaignPerformanceQuery = z
  .strictObject({ ...performancePeriod, model: attributionModel.default('converting') })
  .superRefine((query, context) => {
    periodRules(query, context);
    if (query.all && (query.from ?? query.to ?? query.days) !== undefined) {
      context.addIssue({
        code: 'custom',
        message: 'Choose either everything or a period.',
        path: ['all'],
      });
    }
  });
export const campaignGoalProgress = campaignGoal.extend({
  value: count,
  /** The days it covers: the campaign's own dates. Null: no limit on that side. */
  from: date.nullable(),
  to: date.nullable(),
  /** Some visits it covers are past the workspace's analytics retention and gone. */
  incomplete: z.boolean(),
  /** How much of those days `value` covers. */
  availability,
});
/**
 * The same results in the period just before, of the same length. Only what both periods can be
 * relied on for is given; anything else is null, and never compared.
 */
export const campaignComparison = z.strictObject({
  from: date,
  to: date,
  /** The period asked for isn't over, so this one is cut off at the same point. */
  soFar: z.boolean(),
  visits: count.nullable(),
  conversions: count.nullable(),
  newContacts: count.nullable(),
  conversion: visitConversion.nullable(),
});
export const campaignPerformance = z.strictObject({
  timeZone: z.string(),
  from: date,
  to: date,
  interval: z.enum(['day', 'month']),
  all: z.boolean(),
  model: attributionModel,
  /** False while past conversions are still being marked as new or existing contacts. */
  contactsReady: z.boolean(),
  results: campaignResults.extend({
    /** Different people who were contacts already, and weren't gained by it in the period. */
    existingContacts: count,
    /** Conversions of contacts Nithly can't tell were new or not. */
    contactsUnknown: count,
  }),
  /** The same under either model. */
  conversion: visitConversion,
  availability: resultsAvailability,
  /** Null for everything recorded, before the campaign began, and when nothing can be compared. */
  previous: campaignComparison.nullable(),
  /** As in the traffic report: when visits weren't counted, and from when tabs share one. */
  gaps: visitGaps,
  possibleGaps: visitGaps,
  sharedVisitsFrom: date.nullable(),
  series: z.array(
    z.strictObject({
      start: date,
      visits: count,
      conversions: count,
      /** False when visits weren't counted at any time of it, so that none means nothing. */
      counted: z.boolean(),
    }),
  ),
  /** By `utm_source` and `utm_medium` together, so paid and organic stay apart. */
  channels: z
    .array(campaignResults.extend({ source: z.string().nullable(), medium: z.string().nullable() }))
    .max(campaignLimits.rows),
  otherChannels: campaignResults,
  links: z
    .array(
      campaignResults.extend({
        id,
        name: z.string(),
        channel: campaignChannel,
        paid: z.boolean(),
        /** Visits to a form's own page aren't counted, only its responses. */
        leadsTo: z.enum(['form', 'page']),
      }),
    )
    .max(campaignLimits.rows),
  /** The campaign's name with tags no link has, and links past those listed. */
  otherLinks: campaignResults,
  forms: z
    .array(z.strictObject({ id, name: z.string(), conversions: count, newContacts: count }))
    .max(campaignLimits.rows),
  otherForms: z.strictObject({ conversions: count, newContacts: count }),
  goals: z.array(campaignGoalProgress),
  /** Null for people who can't see budgets, or while nothing has been recorded. */
  costs: z
    .strictObject({
      currency,
      /** Expenses dated in the period. */
      spent: count,
      /** To the nearest smallest unit. Null when there's nothing to divide by. */
      perConversion: count.nullable(),
      perNewContact: count.nullable(),
    })
    .nullable(),
});

export const campaignExpenseInput = z.strictObject({
  amount: amount.min(1),
  date,
  description: text(campaignLimits.expenseText).default(''),
  channel: campaignChannel.nullable().default(null),
  currency: currencyCode.optional(),
  operationId: id,
});
export const updateCampaignExpense = z.strictObject({
  amount: amount.min(1).optional(),
  date: date.optional(),
  description: text(campaignLimits.expenseText).optional(),
  channel: campaignChannel.nullable().optional(),
});
export const campaignExpense = z.strictObject({
  id,
  amount,
  date,
  description: z.string(),
  channel: campaignChannel.nullable(),
  addedBy: person.nullable(),
  addedAt: instant,
});
export const campaignExpensesQuery = z.strictObject(pageQuery);
export const campaignExpenses = pageOf(campaignExpense).extend({ money: campaignMoney });
export const campaignRef = z.strictObject({ id });

export type CampaignObjective = z.infer<typeof campaignObjective>;
export type CampaignState = z.infer<typeof campaignState>;
export type CampaignGoal = z.infer<typeof campaignGoal>;
export type CampaignGoalProgress = z.infer<typeof campaignGoalProgress>;
export type CampaignResults = z.infer<typeof campaignResults>;
export type ResultsAvailability = z.infer<typeof resultsAvailability>;
export type CampaignComparison = z.infer<typeof campaignComparison>;
export type CampaignMoney = z.infer<typeof campaignMoney>;
export type CampaignRow = z.infer<typeof campaignRow>;
export type CampaignDetail = z.infer<typeof campaignDetail>;
export type CampaignPage = z.infer<typeof campaignPage>;
export type CampaignPageQuery = z.infer<typeof campaignPageQuery>;
export type CampaignExportRequest = z.infer<typeof campaignExportRequest>;
export type CampaignOptions = z.infer<typeof campaignOptions>;
export type CampaignChannel = z.infer<typeof campaignChannel>;
export type LinkTags = z.infer<typeof linkTags>;
export type TrackingLink = z.infer<typeof trackingLink>;
export type TrackingLinkRow = z.infer<typeof trackingLinkRow>;
export type TrackingLinkPage = z.infer<typeof trackingLinkPage>;
export type TrackingLinkPageQuery = z.infer<typeof trackingLinkPageQuery>;
export type UnclaimedNames = z.infer<typeof unclaimedNames>;
export type CampaignNamesPreview = z.infer<typeof campaignNamesPreview>;
export type CampaignAsset = z.infer<typeof campaignAsset>;
export type CampaignAssetType = z.infer<typeof campaignAssetType>;
export type AssetCampaigns = z.infer<typeof assetCampaigns>;
export type CampaignPerformance = z.infer<typeof campaignPerformance>;
export type CampaignPerformanceQuery = z.infer<typeof campaignPerformanceQuery>;
export type CampaignExpense = z.infer<typeof campaignExpense>;
export type CampaignExpenses = z.infer<typeof campaignExpenses>;
