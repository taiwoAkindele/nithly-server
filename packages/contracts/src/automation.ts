import { z } from 'zod';

/**
 * Automation: workflows a business sets up once. Each has a trigger and a list of actions; a run
 * is one workflow acting on one thing that happened. The first trigger is an accepted form
 * response, and the first actions add tags to its contact and send a confirmation email.
 */
export const automationLimits = {
  name: 120,
  /** Workflows that aren't archived. */
  workflows: 100,
  /** Turned on at once for one form. */
  activePerForm: 10,
  actions: 5,
  tags: 10,
  subject: 120,
  message: 2_000,
  linkLabel: 40,
  fromName: 50,
  url: 2_000,
  replyAddresses: 10,
  /** Runs one search counts and pages through. */
  runsCounted: 10_000,
  /** A run, and the record of an email it sent, are kept this many days. */
  historyDays: 180,
} as const;

const id = z.uuid();
const instant = z.iso.datetime();
const count = z.number().int().nonnegative();
const revision = z.number().int().nonnegative();
const person = z.strictObject({ id, name: z.string().min(1).nullable(), email: z.email() });
const reference = z.strictObject({ id, name: z.string() });
/** Text people write: lines are kept, other control characters refused. */
const text = (limit: number) =>
  z
    .string()
    .trim()
    .max(limit)
    // eslint-disable-next-line no-control-regex
    .refine((value) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value));
/** The same on one line, for subjects and names. */
const line = (limit: number) =>
  z
    .string()
    .trim()
    .max(limit)
    // eslint-disable-next-line no-control-regex
    .refine((value) => !/[\u0000-\u001f\u007f\u2028\u2029]/.test(value));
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
/** A reason as a code. New ones are added over time, so a reader needs words for one it doesn't know. */
export const automationReason = z.string().regex(/^[a-z][a-z0-9_]{0,59}$/);

/** What people may do with automation, given on its own like contacts and campaigns. */
export const automationPermissions = [
  'automation.read',
  'automation.manage',
  'automation.publish',
] as const;
export const automationPermission = z.enum(automationPermissions);
/** Null: the role's own set. */
export const automationAccess = z
  .array(automationPermission)
  .max(automationPermissions.length)
  .nullable();

/** What starts a workflow. Each type has its own settings. */
export const workflowTrigger = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('form.response_accepted'),
    /** Any accepted response to this form: from its page, an embed or the API. */
    formId: id,
  }),
]);
export const workflowTriggerType = z.enum(['form.response_accepted']);
export const emailLink = z.strictObject({
  label: line(automationLimits.linkLabel),
  url: z.string().trim().max(automationLimits.url),
});
/** What a confirmation says. A draft may be unfinished; publishing checks it. */
export const emailContent = z.strictObject({
  /** The sender's name, which always ends in “via Nithly”. Null: the workspace's name. */
  fromName: line(automationLimits.fromName)
    .transform((name) => name || null)
    .nullable()
    .default(null),
  subject: line(automationLimits.subject),
  message: text(automationLimits.message),
  /** One link, to a page of a verified website of this workspace. */
  link: emailLink.nullable(),
  /** Where replies go. Null: the email can't be replied to. */
  replyToId: id.nullable(),
});
/** What a workflow does. `id` names the action for as long as the workflow has it. */
export const workflowAction = z.discriminatedUnion('type', [
  z.strictObject({
    id,
    type: z.literal('contact.add_tags'),
    tagIds: z.array(id).max(automationLimits.tags),
  }),
  z.strictObject({ id, type: z.literal('email.confirmation'), ...emailContent.shape }),
]);
export const workflowActionType = z.enum(['contact.add_tags', 'email.confirmation']);
const actions = z
  .array(workflowAction)
  .max(automationLimits.actions)
  .refine((list) => new Set(list.map((action) => action.id)).size === list.length, {
    message: 'Each action needs its own ID.',
  });

export const workflowStatus = z.enum(['draft', 'active', 'paused', 'archived']);
export const createWorkflow = z.strictObject({
  name: line(automationLimits.name).min(1),
  trigger: workflowTrigger,
  actions: actions.default([]),
  operationId: id,
});
export const workflowRef = z.strictObject({ id });
/** Saves the draft. What is already on keeps running as published until it is published again. */
export const updateWorkflow = z.strictObject({
  revision,
  name: line(automationLimits.name).min(1).optional(),
  /** Only before it is first turned on: its history belongs to its form. */
  trigger: workflowTrigger.optional(),
  actions: actions.optional(),
});
export const publishWorkflow = z.strictObject({
  revision,
  /** Turn it on as well. One that is already on stays on. */
  activate: z.boolean(),
});

/**
 * Something about a workflow to put right. One that is `blocking` stops it from being published
 * or turned on; the others say why a workflow that is on doesn't do all it says.
 */
export const workflowIssue = z.strictObject({
  code: automationReason,
  blocking: z.boolean(),
  /** The action it is about; null for the workflow itself. */
  actionId: id.nullable(),
});
export const workflowRow = z.strictObject({
  id,
  name: z.string(),
  status: workflowStatus,
  form: z.strictObject({ id, name: z.string(), status: z.string() }).nullable(),
  /** What it does as published, or as drafted before then. */
  actions: z.array(workflowActionType).max(automationLimits.actions),
  version: z.number().int().positive().nullable(),
  /** The draft differs from what is published. */
  unpublishedChanges: z.boolean(),
  /** How often it ran, of what its history keeps. Counting stops at `runsCounted`. */
  runs: z.number().int().min(0).max(automationLimits.runsCounted),
  lastRunAt: instant.nullable(),
  /** Runs of the last 7 days with an action that failed. */
  recentProblems: count,
  createdAt: instant,
  updatedAt: instant,
});
export const workflowDetail = workflowRow.extend({
  revision,
  draft: z.strictObject({ trigger: workflowTrigger, actions: z.array(workflowAction) }),
  published: z
    .strictObject({
      version: z.number().int().positive(),
      publishedAt: instant,
      publishedBy: person.nullable(),
      actions: z.array(workflowAction),
    })
    .nullable(),
  /** Since when it has been on; null while it is off. */
  activeSince: instant.nullable(),
  issues: z.array(workflowIssue),
  createdBy: person.nullable(),
  updatedBy: person.nullable(),
});
/** What was published when, newest first. A version never changes, and a run names its own. */
export const workflowVersion = z.strictObject({
  version: z.number().int().positive(),
  publishedAt: instant,
  publishedBy: person.nullable(),
  /** The one that runs while the workflow is on. */
  current: z.boolean(),
  actions: z.array(workflowAction).max(automationLimits.actions),
});
export const workflowVersionQuery = z.strictObject(pageQuery);
export const workflowVersionPage = pageOf(workflowVersion);
export const workflowPageQuery = z.strictObject({
  q: z.string().trim().max(100).default(''),
  /** `current`: everything that isn't archived. */
  status: z.union([workflowStatus, z.enum(['current', 'all'])]).default('current'),
  formId: id.optional(),
  sort: z.enum(['name', 'createdAt', 'updatedAt']).default('updatedAt'),
  direction: z.enum(['asc', 'desc']).default('desc'),
  ...pageQuery,
});
export const workflowPage = pageOf(workflowRow);

/** What the editor offers to choose from, in one request. */
export const workflowOptions = z.strictObject({
  forms: z
    .array(z.strictObject({ id, name: z.string(), status: z.string(), asksForEmail: z.boolean() }))
    .max(1_000),
  /** Null for people who can't see contacts, so can't choose tags. */
  tags: z.array(reference).max(1_000).nullable(),
  /** Host names a link in an email may lead to: this workspace's verified websites. */
  hostnames: z.array(z.string()).max(1_000),
});

/**
 * How a run ended. `waiting`: an action hasn't finished. `succeeded`: every action was done.
 * `partial`: some were, and the rest didn't apply. `skipped`: none applied. `failed`: at least one
 * couldn't be done. `cancelled`: stopped before anything was done.
 */
export const runStatus = z.enum([
  'waiting',
  'succeeded',
  'partial',
  'skipped',
  'failed',
  'cancelled',
]);
/** `unconfirmed`: it may have been done, and doing it again could repeat it. */
export const runActionStatus = z.enum([
  'waiting',
  'running',
  'done',
  'skipped',
  'failed',
  'cancelled',
  'unconfirmed',
]);
/**
 * What is known of an email. `sent`: the email service accepted it. `delivered`: the recipient's
 * mail server did, which doesn't say that it reached the inbox or was read.
 */
export const deliveryStatus = z.enum([
  'sending',
  'sent',
  'delivered',
  'delayed',
  'bounced',
  'complained',
  'blocked',
  'failed',
  'unconfirmed',
  'not_sent',
]);
export const emailDelivery = z.strictObject({
  status: deliveryStatus,
  sentAt: instant.nullable(),
  deliveredAt: instant.nullable(),
  /** When it bounced, was reported as spam, was blocked or failed. */
  problemAt: instant.nullable(),
});
export const runAction = z.strictObject({
  id,
  type: workflowActionType,
  status: runActionStatus,
  reason: automationReason.nullable(),
  attempts: count,
  startedAt: instant.nullable(),
  finishedAt: instant.nullable(),
  /** When it is tried again; null when it is finished or due now. */
  nextAttemptAt: instant.nullable(),
  /** For an email that was handed over, or may have been. */
  delivery: emailDelivery.nullable(),
});
export const runSource = z.enum(['hosted', 'embed', 'api']);
/** One run. It holds no address, answer or message: those stay with the response and workflow. */
export const workflowRun = z.strictObject({
  id,
  workflow: reference.nullable(),
  version: z.number().int().positive(),
  form: reference.nullable(),
  /** The response it is about, for people who may read responses. */
  submissionId: id.nullable(),
  source: runSource,
  /** When the response arrived. */
  occurredAt: instant,
  createdAt: instant,
  finishedAt: instant.nullable(),
  status: runStatus,
  actions: z.array(runAction).max(automationLimits.actions),
});
/** Sent in the body, so an address never appears in a web address or a log. */
export const searchWorkflowRuns = z
  .strictObject({
    workflowId: id.optional(),
    formId: id.optional(),
    status: runStatus.optional(),
    action: workflowActionType.optional(),
    /** Days in the workspace's time zone, both included. */
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    /** These two need permission to read responses. */
    submissionId: id.optional(),
    email: z.email().max(254).trim().toLowerCase().optional(),
    /** Needs permission to see contacts. */
    contactId: id.optional(),
    page: z.number().int().min(1).max(100_000).default(1),
    pageSize: z.number().int().min(1).max(100).default(20),
  })
  .refine(({ from, to }) => !from || !to || from <= to, {
    message: 'The end date is before the start date.',
    path: ['to'],
  });
export const workflowRunPage = pageOf(workflowRun).extend({
  /** There are more than `total`: counting stops there, and the filters find the rest. */
  capped: z.boolean(),
});

/** What an email will look like. The server puts it together, so the preview is what is sent. */
export const previewEmail = emailContent;
export const emailPreview = z.strictObject({
  from: z.string(),
  replyTo: z.string().nullable(),
  subject: z.string(),
  text: z.string(),
});
/** `sentTo`: the signed-in person's own address, the only one a test goes to. */
export const testEmailSent = z.strictObject({ sentTo: z.email() });

/**
 * Whether this workspace's workflows can email people now. `off`: nobody's do yet. `not_enabled`:
 * turned off for this workspace. `held`: stopped for this workspace.
 * `paused`: stopped for everyone; emails wait for a few hours in case it starts again.
 */
export const emailSendingState = z.enum(['ready', 'off', 'not_enabled', 'held', 'paused']);
export const emailSending = z.strictObject({
  state: emailSendingState,
  reason: automationReason.nullable(),
  /** The address emails come from; null while the state is `off`. */
  sender: z.string().nullable(),
  /** Emails to people today (UTC), and the most this workspace may send in a day. */
  today: z.strictObject({ used: count, limit: count }),
});

export const replyAddressStatus = z.enum(['pending', 'expired', 'verified', 'unavailable']);
export const replyAddress = z.strictObject({
  id,
  email: z.email(),
  status: replyAddressStatus,
  /** The signed-in person's own account address when it was added; it needed no email. */
  account: z.boolean(),
  /** A workflow that is on uses it, so it can't be removed. */
  inUse: z.boolean(),
  createdAt: instant,
  verifiedAt: instant.nullable(),
});
export const replyAddresses = z.array(replyAddress).max(automationLimits.replyAddresses);
export const addReplyAddress = z.strictObject({ email: z.email().max(254).trim().toLowerCase() });
const proof = z.base64url().length(43);
export const readReplyAddress = z.strictObject({ token: proof });
export const replyAddressRequest = z.strictObject({
  workspace: z.string(),
  email: z.email(),
  expiresAt: instant,
});
export const answerReplyAddress = z.strictObject({
  token: proof,
  answer: z.enum(['confirm', 'decline']),
});

export type AutomationPermission = z.infer<typeof automationPermission>;
export type WorkflowTrigger = z.infer<typeof workflowTrigger>;
export type WorkflowTriggerType = z.infer<typeof workflowTriggerType>;
export type WorkflowAction = z.infer<typeof workflowAction>;
export type WorkflowActionType = z.infer<typeof workflowActionType>;
export type WorkflowStatus = z.infer<typeof workflowStatus>;
export type WorkflowIssue = z.infer<typeof workflowIssue>;
export type WorkflowRow = z.infer<typeof workflowRow>;
export type WorkflowDetail = z.infer<typeof workflowDetail>;
export type WorkflowVersionQuery = z.infer<typeof workflowVersionQuery>;
export type WorkflowVersionPage = z.infer<typeof workflowVersionPage>;
export type WorkflowPageQuery = z.infer<typeof workflowPageQuery>;
export type WorkflowPage = z.infer<typeof workflowPage>;
export type WorkflowOptions = z.infer<typeof workflowOptions>;
export type RunStatus = z.infer<typeof runStatus>;
export type RunActionStatus = z.infer<typeof runActionStatus>;
export type RunAction = z.infer<typeof runAction>;
export type WorkflowRun = z.infer<typeof workflowRun>;
export type SearchWorkflowRuns = z.infer<typeof searchWorkflowRuns>;
export type WorkflowRunPage = z.infer<typeof workflowRunPage>;
export type DeliveryStatus = z.infer<typeof deliveryStatus>;
export type EmailDelivery = z.infer<typeof emailDelivery>;
export type EmailContent = z.infer<typeof emailContent>;
export type EmailPreview = z.infer<typeof emailPreview>;
export type EmailSendingState = z.infer<typeof emailSendingState>;
export type EmailSending = z.infer<typeof emailSending>;
export type ReplyAddress = z.infer<typeof replyAddress>;
export type ReplyAddressRequest = z.infer<typeof replyAddressRequest>;
