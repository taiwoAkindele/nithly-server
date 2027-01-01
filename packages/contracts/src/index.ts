import { z } from 'zod';
import {
  collectionHold,
  collectionReadiness,
  fieldId,
  formDraft,
  formDraftInput,
  privacyDetails,
  privacyRetention,
} from './forms.js';
import {
  contactMapping,
  contactMappingInput,
  contactRetentionDays,
  personContact,
} from './contacts.js';
import {
  automationAccess,
  type AutomationPermission,
  automationPermissions,
} from './automation.js';
import { currencyCode } from './money.js';
import {
  attributionModel,
  periodRules,
  reportFields,
  visitAvailability,
  visitGaps,
} from './periods.js';

export * from './answers.js';
export * from './automation.js';
export * from './campaigns.js';
export * from './contacts.js';
export * from './forms.js';
export * from './hostname.js';
export * from './money.js';
export {
  attributionModel,
  availability,
  responseRangeDaysLimit,
  type AttributionModel,
  type Availability,
  type VisitGaps,
} from './periods.js';

export const apiBase = '/api/v1';
export const id = z.uuid();
export const email = z.email().max(254);
export const role = z.enum(['owner', 'administrator', 'member']);

/**
 * What a person may do with contacts, each granted on its own. A role gives a starting set
 * (`rolePermissions`); a person's own contact access, when set, replaces that set entirely.
 */
export const contactPermissions = [
  'contacts.read',
  'contacts.create',
  'contacts.edit',
  'contacts.assign',
  'contacts.import',
  'contacts.export',
  'contacts.delete',
  'contacts.settings',
] as const;
export const contactPermission = z.enum(contactPermissions);
/** Null: the role's own set. */
export const contactAccess = z.array(contactPermission).max(contactPermissions.length).nullable();

/** What a person may do with campaigns, and with their money, granted the same way as contacts. */
export const campaignPermissions = [
  'campaigns.read',
  'campaigns.manage',
  'campaigns.budget.read',
  'campaigns.budget.manage',
] as const;
export const campaignPermission = z.enum(campaignPermissions);
/** Null: the role's own set. */
export const campaignAccess = z
  .array(campaignPermission)
  .max(campaignPermissions.length)
  .nullable();

/**
 * Every workspace capability has a name. Code checks permissions, never roles, so a new role is a
 * change to `rolePermissions` alone. Permissions a client doesn't recognise grant it nothing.
 */
export const permissions = [
  'workspace.read',
  'workspace.update',
  'members.read',
  'members.invite',
  'members.remove',
  /** Set a member's contact access. */
  'members.access',
  /** Make someone an administrator, or a member again. */
  'members.roles',
  'invitations.read',
  'invitations.manage',
  'websites.read',
  'websites.create',
  'websites.update',
  'websites.verify',
  'websites.lifecycle',
  'integrations.manage',
  'forms.read',
  'forms.manage',
  'submissions.read',
  'submissions.manage',
  'submissions.export',
  'submissions.delete',
  'privacy.read',
  'privacy.manage',
  'reports.read',
  ...contactPermissions,
  ...campaignPermissions,
  ...automationPermissions,
] as const;
export const permission = z.enum(permissions);
export type Role = z.infer<typeof role>;
export type Permission = z.infer<typeof permission>;
export type ContactPermission = z.infer<typeof contactPermission>;
export type CampaignPermission = z.infer<typeof campaignPermission>;

/** Kept with owners: permanent erasure, retention, and who is an administrator. */
const ownerOnly = ['submissions.delete', 'privacy.manage', 'members.roles'] as const;
type OwnerOnly = (typeof ownerOnly)[number];
export const rolePermissions = {
  owner: permissions,
  administrator: permissions.filter(
    (name): name is Exclude<Permission, OwnerOnly> =>
      !(ownerOnly as readonly string[]).includes(name),
  ),
  // Members see form definitions and conversion counts but no personal data. Contacts are personal
  // data, so a member has no contact access until someone who may grant it does. Campaigns hold
  // plans and money, and automation writes to the public, so the same goes for them.
  member: ['workspace.read', 'members.read', 'websites.read', 'forms.read', 'reports.read'],
} as const satisfies Record<Role, readonly Permission[]>;

/** Someone's own access to one area, set per person. Missing or null: their role's. */
export type OwnAccess = {
  contactAccess?: readonly ContactPermission[] | null | undefined;
  campaignAccess?: readonly CampaignPermission[] | null | undefined;
  automationAccess?: readonly AutomationPermission[] | null | undefined;
};

/** What someone may do: their role's permissions, with their own access where it was set. */
export const effectivePermissions = (memberRole: Role, own: OwnAccess = {}): Permission[] => {
  const base: readonly string[] = rolePermissions[memberRole];
  const areas: { names: readonly string[]; access: readonly string[] | null | undefined }[] = [
    { names: contactPermissions, access: own.contactAccess },
    { names: campaignPermissions, access: own.campaignAccess },
    { names: automationPermissions, access: own.automationAccess },
  ];
  return permissions.filter((name) => {
    const area =
      memberRole === 'owner' ? undefined : areas.find(({ names }) => names.includes(name));
    return (area?.access ?? base).includes(name);
  });
};

const directoryQuery = z.strictObject({
  q: z.string().trim().max(100).default(''),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const memberPageQuery = directoryQuery.extend({
  role: role.optional(),
  sort: z.enum(['name', 'email', 'role', 'joinedAt']).default('name'),
  direction: z.enum(['asc', 'desc']).default('asc'),
});

export const invitationStatus = z.enum(['pending', 'accepted', 'rejected', 'cancelled', 'expired']);
export const invitationPageQuery = directoryQuery.extend({
  status: z.union([invitationStatus, z.literal('all')]).default('pending'),
  sort: z.enum(['email', 'sentAt', 'expiresAt']).default('sentAt'),
  direction: z.enum(['asc', 'desc']).default('desc'),
});

const pageOf = <Row extends z.ZodType>(row: Row) =>
  z.strictObject({
    items: z.array(row),
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    pageSize: z.number().int().min(1).max(100),
  });

export const memberDirectoryRow = z.strictObject({
  id,
  email,
  role,
  name: z.string().min(1).nullable(),
  joinedAt: z.iso.datetime().nullable(),
  /** The person's own contact access; null while they have their role's. */
  contactAccess,
  campaignAccess,
  automationAccess,
});

export const invitationDirectoryRow = z.strictObject({
  id,
  email,
  role: role.exclude(['owner']),
  contactAccess,
  campaignAccess,
  automationAccess,
  status: invitationStatus,
  inviter: z.string().min(1).nullable(),
  sentAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime(),
  delivery: z.enum(['sending', 'sent', 'failed']).nullable(),
});

export const memberPage = pageOf(memberDirectoryRow);
export const invitationPage = pageOf(invitationDirectoryRow);

export type MemberPageQuery = z.infer<typeof memberPageQuery>;
export type InvitationPageQuery = z.infer<typeof invitationPageQuery>;
export type MemberDirectoryRow = z.infer<typeof memberDirectoryRow>;
export type InvitationDirectoryRow = z.infer<typeof invitationDirectoryRow>;
export const apiError = z.strictObject({
  code: z.enum([
    'bad_request',
    'validation_failed',
    'unauthenticated',
    'unauthorized',
    'unsupported_media_type',
    'browser_not_allowed',
    'unknown_fields',
    'consent_not_offered',
    'idempotency_conflict',
    'key_limit',
    'forbidden',
    'not_found',
    'conflict',
    'website_limit',
    'website_exists',
    'operation_conflict',
    'stale_website',
    'website_archived',
    'domain_verified',
    'domain_missing',
    'no_active_verification',
    'request_too_large',
    'form_closed',
    'form_archived',
    'form_limit',
    'stale_form',
    'stale_privacy',
    'form_changed',
    'attempt_expired',
    'submission_conflict',
    'export_too_large',
    'response_restricted',
    'too_many_records',
    'stale_contact',
    'contact_exists',
    'contact_restricted',
    'import_running',
    'import_invalid',
    'stale_campaign',
    'campaign_archived',
    'campaign_name_taken',
    'campaign_link_exists',
    'stale_workflow',
    'workflow_archived',
    'workflow_incomplete',
    'workflow_limit',
    'confirmation_exists',
    'reply_address_in_use',
    'email_unavailable',
    'rate_limited',
    'unavailable',
    'internal',
    /** A deletion is recorded and will be done, but can't be confirmed yet. */
    'deletion_pending',
  ]),
  message: z.string(),
  requestId: id,
  fields: z.record(z.string(), z.string()).optional(),
});
export type ApiError = z.infer<typeof apiError>;

export const signIn = z.strictObject({ invite: z.base64url().length(43).optional() });
export const signInResponse = z.strictObject({ authorizationUrl: z.url() });
const accountEmail = email.trim().toLowerCase();
export const passwordSignIn = z.strictObject({
  email: accountEmail,
  password: z.string().min(1).max(128),
});
export const requestRegistrationLink = z.strictObject({
  email: accountEmail,
  inviteId: id.optional(),
});
/**
 * Legal agreements are completed at business onboarding, outside Nithly (owner decision,
 * 2026-12-26). Dashboards built before that decision still send an `agreements` value; it is
 * accepted and ignored for one release, then removed.
 */
const retiredAgreements = z.unknown().optional();
const passwordLink = z.strictObject({
  token: z.base64url().length(43),
  password: z.string().min(15).max(128),
});
export const confirmRegistrationLink = passwordLink.extend({ agreements: retiredAgreements });
export const completedRegistration = z.strictObject({
  ok: z.literal(true),
  inviteId: id.optional(),
});
export const requestPasswordReset = z.strictObject({
  email: accountEmail,
  inviteId: id.optional(),
});
export const confirmPasswordReset = passwordLink;
export const confirmEmailVerification = passwordLink.pick({ token: true });
export const completedPasswordReset = completedRegistration;
export const session = z.strictObject({
  user: z.strictObject({ id, email }),
  expiresAt: z.iso.datetime(),
  invitationPending: z.boolean(),
});
export const updateAccountProfile = z.strictObject({
  firstName: z.string().trim().max(80),
  lastName: z.string().trim().max(80),
});
export const accountProfile = updateAccountProfile.extend({
  id,
  email,
  emailVerifiedAt: z.iso.datetime().nullable(),
  canChangePassword: z.boolean(),
});
export const changeAccountPassword = z.strictObject({
  currentPassword: passwordSignIn.shape.password,
  newPassword: passwordLink.shape.password,
});
export const createOrganization = z.strictObject({
  name: z.string().trim().min(2).max(100),
  operationId: id,
  agreements: retiredAgreements,
});
export const renameOrganization = createOrganization.pick({ name: true });
export const workspacePreference = z.strictObject({ organizationId: id.nullable() });
export const setWorkspacePreference = z.strictObject({ organizationId: id });
export const organization = z.strictObject({
  id,
  name: z.string(),
  role,
  /** What the signed-in user may do here. Show or hide actions with this, not with role. */
  permissions: z.array(permission),
});
export const organizations = z.array(organization);
export const member = z.strictObject({ id, email, role });
export const members = z.array(member);
/** Omitted: a member with the member's contact, campaign and automation access, which is none. */
export const inviteMember = z.strictObject({
  email: email.trim().toLowerCase(),
  role: role.exclude(['owner']).optional(),
  contactAccess: contactAccess.optional(),
  campaignAccess: campaignAccess.optional(),
  automationAccess: automationAccess.optional(),
});
export const setMemberAccess = z.strictObject({
  role: role.exclude(['owner']),
  contactAccess,
  /** Omitted by dashboards from before campaigns, or automation: it stays as it is. */
  campaignAccess: campaignAccess.optional(),
  automationAccess: automationAccess.optional(),
});
export const memberAccess = setMemberAccess.extend({ id, campaignAccess, automationAccess });
export const invitation = z.strictObject({ id, email, expiresAt: z.iso.datetime() });
export const invitations = z.array(invitation);
export const createdInvitation = invitation.extend({ url: z.url(), delivered: z.boolean() });
export const invitationPreview = z.strictObject({
  organizationName: z.string(),
  expiresAt: z.iso.datetime(),
});
export const invitationProof = passwordLink.pick({ token: true });
export const invitationResponsePreview = invitationPreview.extend({
  passwordMode: z.enum(['new', 'existing']),
});
export const joinInvitedOrganization = z.discriminatedUnion('mode', [
  passwordLink.extend({ mode: z.literal('new'), agreements: retiredAgreements }),
  invitationProof.extend({
    mode: z.literal('existing'),
    password: passwordSignIn.shape.password,
  }),
]);
export const seatUsage = z.strictObject({
  limit: z.number().int().positive(),
  occupied: z.number().int().nonnegative(),
  reserved: z.number().int().nonnegative(),
  available: z.number().int().nonnegative(),
});
export const acknowledged = z.strictObject({ ok: z.literal(true) });

export type Session = z.infer<typeof session>;
export type Organization = z.infer<typeof organization>;
export type Member = z.infer<typeof member>;
export type Invitation = z.infer<typeof invitation>;
export type CreatedInvitation = z.infer<typeof createdInvitation>;

/** A website: the business resource forms, analytics and campaigns will belong to. */
export const websiteName = z.string().trim().min(2).max(80);
/** A domain or pasted web address. The server reduces it with normalizeHostname. */
export const domainInput = z.string().trim().min(1).max(2048);
export const websiteStatus = z.enum(['active', 'archived']);
export const liveDomainStatus = z.enum(['unverified', 'verified']);
export const domainReleaseReason = z.enum(['owner_released', 'domain_changed', 'support_recovery']);
export const verificationResult = z.enum([
  'verified',
  'not_found',
  'mismatch',
  'lookup_failed',
  'expired',
  'code_replaced',
  'claimed_elsewhere',
]);
/** Why production is not eligible. Empty when it is. */
export const productionBlocker = z.enum(['archived', 'no_domain', 'domain_unverified']);

export const websiteDomain = z.strictObject({
  id,
  hostname: z.string(),
  status: liveDomainStatus,
  verifiedAt: z.iso.datetime().nullable(),
  /** The current challenge while the domain is unverified; null once verified. */
  verification: z
    .strictObject({
      expiresAt: z.iso.datetime(),
      expired: z.boolean(),
      lastCheckedAt: z.iso.datetime().nullable(),
      lastResult: verificationResult.nullable(),
      /** The DNS record to publish. Only for people who may verify, and only while unexpired. */
      record: z.strictObject({ name: z.string(), value: z.string() }).nullable(),
    })
    .nullable(),
});
export const releasedDomain = z.strictObject({
  id,
  hostname: z.string(),
  releasedAt: z.iso.datetime(),
  reason: domainReleaseReason,
});
export const websiteReadiness = z.strictObject({
  domainVerified: z.boolean(),
  productionEligible: z.boolean(),
  blockers: z.array(productionBlocker),
});
/** A public identifier, not a credential: knowing it grants nothing. */
export const websiteEnvironment = z.strictObject({
  id,
  environment: z.enum(['production', 'development']),
});
export const websitePerson = z.strictObject({ id, name: z.string().min(1).nullable(), email });
export const website = z.strictObject({
  id,
  name: z.string(),
  status: websiteStatus,
  /** Changes with every change to the website; edits send it back to detect a stale page. */
  revision: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  /** Null when the creator's account no longer exists. */
  createdBy: websitePerson.nullable(),
  archivedAt: z.iso.datetime().nullable(),
  /** Live domains. One at most in this release; empty after a release until a new one is set. */
  domains: z.array(websiteDomain),
  /** The most recent released domains, newest first. */
  releasedDomains: z.array(releasedDomain).max(10),
  readiness: websiteReadiness,
  environments: z.array(websiteEnvironment).length(2),
});
export const websiteUsage = z.strictObject({
  /** The workspace's effective limit: its own override, or the configured default. */
  limit: z.number().int().positive(),
  /** Active websites. Archived websites don't count. */
  active: z.number().int().nonnegative(),
  available: z.number().int().nonnegative(),
});
export const websiteRow = z.strictObject({
  id,
  name: z.string(),
  status: websiteStatus,
  hostname: z.string().nullable(),
  domainStatus: liveDomainStatus.nullable(),
  productionEligible: z.boolean(),
  createdAt: z.iso.datetime(),
});
export const websitePageQuery = directoryQuery.extend({
  status: websiteStatus.default('active'),
  sort: z.enum(['name', 'createdAt']).default('createdAt'),
  direction: z.enum(['asc', 'desc']).default('desc'),
});
export const websitePage = pageOf(websiteRow).extend({ usage: websiteUsage });
export const createWebsite = z.strictObject({
  name: websiteName,
  domain: domainInput,
  operationId: id,
});
const expectedRevision = z.number().int().nonnegative();
export const renameWebsite = z.strictObject({ revision: expectedRevision, name: websiteName });
export const setWebsiteDomain = z.strictObject({ revision: expectedRevision, domain: domainInput });
export const releaseDomain = z.strictObject({ confirmHostname: z.string().trim().max(2048) });
export const verificationCheck = z.strictObject({ result: verificationResult, website });

export type Website = z.infer<typeof website>;
export type WebsiteDomain = z.infer<typeof websiteDomain>;
export type WebsiteRow = z.infer<typeof websiteRow>;
export type WebsitePageQuery = z.infer<typeof websitePageQuery>;
export type VerificationResult = z.infer<typeof verificationResult>;
export type ProductionBlocker = z.infer<typeof productionBlocker>;

/** A form belongs to one website. Archived forms are listed apart. */
export const formName = z.string().trim().min(1).max(80);
export const formStatus = z.enum(['draft', 'live', 'closed', 'archived']);
export const formRow = z.strictObject({
  id,
  name: z.string(),
  status: formStatus,
  website: z.strictObject({ id, name: z.string() }),
  /** The published version number, or null if never published. */
  currentVersion: z.number().int().positive().nullable(),
  updatedAt: z.iso.datetime(),
});
export const formPageQuery = directoryQuery.extend({
  /** `active`: draft, live and closed forms. */
  status: z.enum(['active', 'archived']).default('active'),
  websiteId: id.optional(),
  sort: z.enum(['name', 'updatedAt']).default('updatedAt'),
  direction: z.enum(['asc', 'desc']).default('desc'),
});
export const formPage = pageOf(formRow);
export const formProblem = z.strictObject({ fieldId: fieldId.nullable(), message: z.string() });
export const formVersionSummary = z.strictObject({
  id,
  version: z.number().int().positive(),
  publishedAt: z.iso.datetime(),
  publishedBy: websitePerson.nullable(),
  retiredAt: z.iso.datetime().nullable(),
});
export const formDetail = z.strictObject({
  id,
  name: z.string(),
  status: formStatus,
  /** Identifies the hosted page. Not a credential. */
  publicId: z.string(),
  /**
   * Where the form is shared from: its hosted page, and the script that sizes an embedded form
   * to fit. Null when this server has no public host configured.
   */
  links: z.strictObject({ page: z.url(), embedScript: z.url() }).nullable(),
  /** Changes with every change to the form. Renames send it back. */
  revision: z.number().int().nonnegative(),
  /** Changes with every draft edit. Saves, publishing and tests send it back. */
  draftRevision: z.number().int().nonnegative(),
  website: z.strictObject({
    id,
    name: z.string(),
    status: websiteStatus,
    productionEligible: z.boolean(),
  }),
  /** The workspace's privacy readiness for this form, with its own policy link counted. */
  collection: collectionReadiness,
  draft: formDraft,
  /** Which questions save to a contact; null while the form was never asked. */
  contactMapping: contactMapping.nullable(),
  /** True when the draft differs from the published version, or nothing is published. */
  draftChanged: z.boolean(),
  currentVersion: z.number().int().positive().nullable(),
  apiGuide: z
    .strictObject({
      endpoint: z.url(),
      version: z.number().int().positive(),
      fields: z.array(
        z.strictObject({
          id: fieldId,
          label: z.string(),
          type: z.string(),
          required: z.boolean(),
          options: z.array(z.strictObject({ id: z.string(), label: z.string() })).optional(),
        }),
      ),
      consentWording: z.string().nullable(),
    })
    .optional(),
  /** What must be fixed before the draft can be published. Empty when it can be. */
  problems: z.array(formProblem),
  /** The most recent versions, newest first. */
  versions: z.array(formVersionSummary).max(20),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  archivedAt: z.iso.datetime().nullable(),
});
export const createForm = z.strictObject({ websiteId: id, name: formName, operationId: id });
export const renameForm = z.strictObject({ revision: expectedRevision, name: formName });
export const saveFormDraft = z.strictObject({
  draftRevision: expectedRevision,
  draft: formDraftInput,
  /** Omitted by dashboards that don't know it: questions that stay keep what they save to. */
  contactMapping: contactMappingInput.nullable().optional(),
});
export const publishForm = z.strictObject({ draftRevision: expectedRevision });
const testAnswer = z.union([z.string().max(20_000), z.array(z.string().max(64)).max(50)]);
export const testSubmission = z.strictObject({
  attemptId: id,
  draftRevision: expectedRevision,
  answers: z.record(z.string().max(64), testAnswer),
  marketingConsent: z.boolean(),
});
export const testSubmissionResult = z.strictObject({ submissionId: id, replayed: z.boolean() });
/** A member's verdict on a response, and whether it changed anything. */
export const reviewResult = z.strictObject({
  submissionId: id,
  status: z.enum(['accepted', 'spam']),
  changed: z.boolean(),
});
/** How many members one form can notify. */
export const notifyRecipientsLimit = 50;
export const notificationStatus = z.enum(['pending', 'sent', 'failed', 'skipped', 'uncertain']);
export const notificationPerson = z.strictObject({
  id,
  name: z.string().min(1).nullable(),
  email,
  /** Whether their role lets them read responses, which a recipient needs. */
  canReceive: z.boolean(),
});
export const notificationDelivery = z.strictObject({
  id: z.string(),
  /** Null when the member's account no longer exists. */
  recipient: websitePerson.nullable(),
  status: notificationStatus,
  /** About a test response. */
  test: z.boolean(),
  attempts: z.number().int().nonnegative(),
  /** A short code such as `timeout`, `no_access` or `email_disabled`. */
  reason: z.string().nullable(),
  at: z.iso.datetime(),
});
export const formNotifications = z.strictObject({
  /** The form's revision; a change sends it back. */
  revision: z.number().int().nonnegative(),
  /** False while this server is set not to send notification email. */
  emailEnabled: z.boolean(),
  recipients: z.array(id).max(notifyRecipientsLimit),
  /** The workspace's members, to choose from. */
  people: z.array(notificationPerson).max(1_000),
  /** The most recent emails about this form, newest first. */
  recent: z.array(notificationDelivery).max(10),
});
export const setFormNotifications = z.strictObject({
  revision: expectedRevision,
  userIds: z.array(id).max(notifyRecipientsLimit),
});

/** The most rows one export holds. */
export const responseExportRowLimit = 10_000;
/** Responses past this many from the newest can't be paged to; narrow the period instead. */
export const responseDepthLimit = 10_000;
export const responseEnvironment = z.enum(['production', 'development']);
export const responseStatus = z.enum(['accepted', 'spam']);
export const apiKeyEnvironment = z.enum(['production', 'development']);
export const createApiKey = z.strictObject({
  name: z.string().trim().min(1).max(60),
  /** Older clients explicitly request a scoped key. New clients send only the name. */
  environment: apiKeyEnvironment.optional(),
});
export const apiKeyView = z.strictObject({
  id,
  name: z.string(),
  prefix: z.string().length(12),
  environment: apiKeyEnvironment,
  createdAt: z.iso.datetime(),
  createdBy: z.strictObject({ id, name: z.string().nullable() }).nullable(),
  lastUsedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});
export const apiKeyList = z.strictObject({
  active: z.array(apiKeyView).max(25),
  revoked: z.array(apiKeyView).max(10),
});
export const createdApiKey = z.strictObject({ key: apiKeyView, secret: z.string() });
export const apiSubmission = z.strictObject({
  answers: z.record(z.string(), z.unknown()),
  marketingConsent: z.unknown().optional(),
  consentVersion: z.number().int().positive().optional(),
  /**
   * The person asked, by a choice of their own, for an email confirming this submission. Without
   * it none is sent. It says nothing about marketing.
   */
  confirmationEmail: z.boolean().optional(),
  /** Optional; read as `submissionAttribution`. Anything invalid is ignored, never refused. */
  attribution: z.unknown().optional(),
});
export const apiSubmissionReceipt = z.strictObject({ id, received: z.literal(true) });
export const idempotencyKey = z.string().regex(/^[A-Za-z0-9_:.\x2d]{8,100}$/u);

export const responseSource = z.enum(['hosted', 'embed', 'test', 'api']);
/**
 * Which responses: one environment (tests live in development), one status, and a period of at
 * most a year. With no period, the last 30 days.
 */
export const responseFilter = z.strictObject({
  environment: responseEnvironment.default('production'),
  status: responseStatus.default('accepted'),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
});
export const responsePageQuery = responseFilter.extend({
  page: z.coerce.number().int().min(1).max(500).default(1),
  pageSize: z.coerce
    .number()
    .int()
    .refine((size) => [20, 50, 100].includes(size))
    .default(20),
});
/** An exact email, sent in a body so it never appears in an address or a log. */
export const responseSearch = z.strictObject({
  email: email.trim().toLowerCase(),
  environment: responseEnvironment.default('production'),
  status: responseStatus.default('accepted'),
});
export const responseConversion = z.enum(['counted', 'voided', 'none']);
/** The latest emails about a response, in one word. */
export const responseNotified = z.enum(['none', 'sent', 'pending', 'problem', 'not_sent']);
export const responseRow = z.strictObject({
  id,
  receivedAt: z.iso.datetime(),
  source: responseSource,
  /** The published version answered; null for a test of the draft. */
  version: z.number().int().positive().nullable(),
  email: z.string().nullable(),
  /** The first two other answers, shortened, to tell responses apart. */
  preview: z.array(z.strictObject({ label: z.string(), value: z.string() })).max(2),
  status: responseStatus,
  conversion: responseConversion,
  notified: responseNotified,
  /** Processing restricted at the person's request. */
  restricted: z.boolean(),
});
export const responsePage = pageOf(responseRow).extend({
  range: z.strictObject({ from: z.iso.datetime(), to: z.iso.datetime() }),
});
export const responseSearchResult = z.strictObject({
  items: z.array(responseRow).max(100),
  /** All matches; only the newest 100 are listed. */
  total: z.number().int().nonnegative(),
});
export const responseAnswer = z.strictObject({
  fieldId: z.string(),
  label: z.string(),
  type: z.string(),
  /** The answer as people read it: option labels, not identifiers. Empty when unanswered. */
  values: z.array(z.string()),
  /** The answer as stored, for a correction: option identifiers for a choice. */
  raw: z.array(z.string()),
  required: z.boolean(),
  /** The choices a choice question offered, for a correction. Null for other questions. */
  options: z.array(z.strictObject({ id: z.string(), label: z.string() })).nullable(),
});
export const responseEventType = z.enum([
  'received',
  'marked_spam',
  'marked_not_spam',
  'corrected',
  'restricted',
  'unrestricted',
  'consent_withdrawn',
]);
export const responseDetail = z.strictObject({
  id,
  formId: id,
  receivedAt: z.iso.datetime(),
  environment: responseEnvironment,
  source: responseSource,
  version: z.number().int().positive().nullable(),
  /** For a test of the draft: the draft revision it answered. */
  draftRevision: z.number().int().nonnegative().nullable(),
  status: responseStatus,
  signals: z.array(z.enum(['honeypot', 'too_fast', 'burst'])),
  reviewed: z.strictObject({ at: z.iso.datetime(), by: websitePerson.nullable() }).nullable(),
  email: z.string().nullable(),
  answers: z.array(responseAnswer).max(30),
  conversion: z
    .strictObject({
      status: z.enum(['counted', 'voided']),
      occurredAt: z.iso.datetime(),
      history: z
        .array(
          z.strictObject({
            status: z.enum(['counted', 'voided']),
            at: z.iso.datetime(),
            reason: z.enum(['marked_spam', 'marked_not_spam']),
            actor: websitePerson.nullable(),
          }),
        )
        .max(100),
    })
    .nullable(),
  /** What the person chose, when the form asked for marketing consent. */
  marketingConsent: z.enum(['given', 'not_given']).nullable(),
  consent: z
    .strictObject({
      status: z.enum(['given', 'withdrawn']),
      purpose: z.string(),
      wording: z.string(),
      history: z
        .array(
          z.strictObject({
            status: z.enum(['given', 'withdrawn']),
            at: z.iso.datetime(),
            channel: z.enum(['form', 'dashboard', 'request', 'api']),
          }),
        )
        .max(100),
    })
    .nullable(),
  notifications: z.array(notificationDelivery).max(50),
  events: z
    .array(
      z.strictObject({
        type: responseEventType,
        at: z.iso.datetime(),
        actor: websitePerson.nullable(),
      }),
    )
    .max(100),
  /** When retention erases it. */
  retainUntil: z.iso.datetime(),
  restricted: z.strictObject({ at: z.iso.datetime(), by: websitePerson.nullable() }).nullable(),
  /** Which answers were corrected, when and by whom; never the old value. */
  corrections: z
    .array(
      z.strictObject({
        fieldId: z.string(),
        label: z.string(),
        at: z.iso.datetime(),
        by: websitePerson.nullable(),
      }),
    )
    .max(100),
});
/** A member's correction of one answer, checked against the question as it was asked. */
export const correctAnswer = z.strictObject({
  fieldId: z.string().max(64),
  value: z.union([z.string().max(20_000), z.array(z.string().max(64)).max(50)]),
});
export const restrictionResult = z.strictObject({ restricted: z.boolean(), changed: z.boolean() });
export const consentWithdrawal = z.strictObject({ withdrawn: z.number().int().nonnegative() });
/** The most records one personal data request covers; more must be handled with support. */
export const personalDataLimit = 500;
export const personalDataQuery = z.strictObject({ email: email.trim().toLowerCase() });
export const personRecord = z.strictObject({
  id,
  form: z.strictObject({ id, name: z.string() }),
  website: z.strictObject({ id, name: z.string() }).nullable(),
  receivedAt: z.iso.datetime(),
  environment: responseEnvironment,
  status: responseStatus,
  restricted: z.boolean(),
  /** Marketing consent: what was chosen, or whether it was later withdrawn. */
  consent: z.enum(['given', 'withdrawn', 'not_given']).nullable(),
});
export const personalData = z.strictObject({
  email: z.string(),
  /** Every record found; more than the limit can't be handled here. */
  total: z.number().int().nonnegative(),
  records: z.array(personRecord).max(personalDataLimit),
  /** Their contact, for people who may see contacts and responses. */
  contact: personContact.nullable(),
  /** They unsubscribed from marketing. Kept when everything else is deleted. */
  unsubscribed: z.boolean(),
});
/** Deleting everything for one address: the address is typed again to confirm. */
export const deletePersonalData = personalDataQuery.extend({
  confirm: z.string().trim().toLowerCase().max(254),
});
export const personalDataDeleted = z.strictObject({
  deleted: z.number().int().nonnegative(),
  contacts: z.number().int().nonnegative(),
});
export const responseExportRequest = responseFilter;
/** A single-use download code: 32 random bytes, base64url. */
export const exportTicket = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/**
 * A single-use download, valid for a minute, for the member who asked. The code is sent back in
 * the body of `POST /exports/download`, never in an address, so no log or history keeps it.
 */
export const responseExport = z.strictObject({
  ticket: exportTicket,
  rows: z.number().int().nonnegative(),
  expiresAt: z.iso.datetime(),
});
export const exportDownload = z.strictObject({ ticket: exportTicket });

export type FormRow = z.infer<typeof formRow>;
export type FormPageQuery = z.infer<typeof formPageQuery>;
export type FormDetail = z.infer<typeof formDetail>;
export type FormVersionSummary = z.infer<typeof formVersionSummary>;
export type FormNotifications = z.infer<typeof formNotifications>;
export type NotificationDelivery = z.infer<typeof notificationDelivery>;
export type ReviewResult = z.infer<typeof reviewResult>;
export type ResponseFilter = z.infer<typeof responseFilter>;
export type ResponsePageQuery = z.infer<typeof responsePageQuery>;
export type ResponseRow = z.infer<typeof responseRow>;
export type ResponsePage = z.infer<typeof responsePage>;
export type ResponseSearchResult = z.infer<typeof responseSearchResult>;
export type ResponseDetail = z.infer<typeof responseDetail>;
export type ResponseExport = z.infer<typeof responseExport>;
export type ResponseAnswer = z.infer<typeof responseAnswer>;
export type PersonalData = z.infer<typeof personalData>;
export type PersonRecord = z.infer<typeof personRecord>;

/** How long analytics keeps page views and visits, set per workspace (product defaults). */
export const analyticsRetention = z.strictObject({
  pageViewDays: z.number().int().min(1).max(396),
  sessionDays: z.number().int().min(30).max(760),
});
export const analyticsRetentionDefaults = { pageViewDays: 90, sessionDays: 396 } as const;

/** A workspace's privacy settings, as owners see and change them. */
export const privacySettings = z.strictObject({
  /** 0 until the first save. Saves send it back, so a stale page is refused. */
  revision: z.number().int().nonnegative(),
  /** The workspace privacy policy link, if any. */
  details: privacyDetails,
  /** Null until an owner confirms it; until then the defaults apply. */
  retention: privacyRetention.nullable(),
  defaults: privacyRetention,
  /** A support hold, if any: shown as a status, never with its reason or notes. */
  hold: collectionHold.nullable(),
  /** Analytics retention in force (the defaults until an owner saves it), and the defaults. */
  analytics: z.strictObject({ retention: analyticsRetention, defaults: analyticsRetention }),
  /** Days without activity after which contacts are deleted. Null: kept until deleted. */
  contactRetentionDays,
  readiness: collectionReadiness,
  updatedAt: z.iso.datetime().nullable(),
  updatedBy: websitePerson.nullable(),
});
export const savePrivacyDetails = privacyDetails.extend({
  revision: z.number().int().nonnegative(),
});
export const savePrivacyRetention = privacyRetention.extend({
  revision: z.number().int().nonnegative(),
});
/** Applies to analytics received afterwards; what is stored keeps its own expiry. */
export const saveAnalyticsRetention = analyticsRetention.extend({
  revision: z.number().int().nonnegative(),
});
/** Applies to contacts already stored: the next sweep moves the inactive ones to deleted. */
export const saveContactRetention = z.strictObject({
  days: contactRetentionDays,
  revision: z.number().int().nonnegative(),
});
export type PrivacySettingsView = z.infer<typeof privacySettings>;

/**
 * Reporting. Days start at midnight in the workspace's reporting time zone, an IANA name the
 * platform's Intl knows. Workspaces that never chose one use West Africa Time.
 */
export const defaultReportingTimeZone = 'Africa/Lagos';
const timeZoneName = /^(?:UTC|[A-Z][A-Za-z_-]*(?:\/[A-Za-z0-9_+-]+)+)$/u;
/**
 * Whether this is a time zone name reports can use: an IANA name (or UTC) the platform's Intl
 * knows. Platforms list different spellings of some zones (Asia/Kolkata, Asia/Calcutta), so any
 * name Intl accepts is taken, but never a bare offset.
 */
export const isReportingTimeZone = (value: string) => {
  if (!timeZoneName.test(value)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
};
export const reportingTimeZone = z
  .string()
  .min(1)
  .max(64)
  .refine(isReportingTimeZone, 'Choose a time zone from the list.');
export const reportingSettings = z.strictObject({
  reportingTimeZone: z.string(),
  /** What the workspace plans and records money in. Null until someone chooses it. */
  currency: z.string().nullable(),
});
export const saveReportingSettings = z.strictObject({
  reportingTimeZone,
  /** Omitted: it stays as it is. Campaigns that already hold money keep their own. */
  currency: currencyCode.optional(),
});

/** Up to this many days a report counts by day; longer periods count by month. */
export const reportDailyDaysLimit = 92;
/** The most websites and forms a report lists by name; the rest are summed. */
export const reportRowsLimit = 100;
/** The most websites offered as a filter. */
export const reportWebsitesLimit = 500;

/** Every report can be of one campaign, for people who can see campaigns. */
const reportQuery = { ...reportFields, campaignId: id.optional() };
/** Conversions are also counted for one form. Visits aren't: they belong to a website. */
const conversionQuery = { ...reportQuery, formId: id.optional() };
/** With a campaign: conversions credited to it by the visit they were sent in. */
export const conversionReportQuery = z.strictObject(conversionQuery).superRefine(periodRules);
/** Where a conversion's response came in. `unknown`: counted before the entry point was kept. */
export const conversionSource = z.enum(['hosted', 'embed', 'api', 'unknown']);
const conversionCount = z.number().int().nonnegative();
export const conversionReport = z.strictObject({
  timeZone: z.string(),
  from: z.iso.date(),
  to: z.iso.date(),
  /** Day buckets up to `reportDailyDaysLimit` days, month buckets beyond. */
  interval: z.enum(['day', 'month']),
  /** Counted conversions in the period: accepted production responses, never spam or tests. */
  total: conversionCount,
  /** Every bucket in order, empty ones included. A month bucket starts on `from` or the 1st. */
  series: z
    .array(z.strictObject({ start: z.iso.date(), count: conversionCount }))
    .max(reportDailyDaysLimit),
  /** Websites with conversions in the period, most first. */
  byWebsite: z
    .array(z.strictObject({ id, name: z.string(), archived: z.boolean(), count: conversionCount }))
    .max(reportRowsLimit),
  /** Conversions of websites past the ones listed. */
  otherWebsites: conversionCount,
  byForm: z
    .array(
      z.strictObject({
        id,
        name: z.string(),
        websiteId: id,
        archived: z.boolean(),
        count: conversionCount,
      }),
    )
    .max(reportRowsLimit),
  otherForms: conversionCount,
  bySource: z
    .array(z.strictObject({ source: conversionSource, count: conversionCount }))
    .max(conversionSource.options.length),
  /** The workspace's websites, active first, for the filter. */
  websites: z
    .array(z.strictObject({ id, name: z.string(), archived: z.boolean() }))
    .max(reportWebsitesLimit),
});
export type ReportingSettings = z.infer<typeof reportingSettings>;
export type ConversionReportQuery = z.infer<typeof conversionReportQuery>;
export type ConversionReport = z.infer<typeof conversionReport>;
export type ConversionSource = z.infer<typeof conversionSource>;

/**
 * Website analytics. A tracking ID is a website environment's public identifier: not a secret.
 * The script sends nothing before the visitor's tracking consent; see docs/api/analytics.md.
 */
export const analyticsReference = z.string().regex(/^[A-Za-z0-9_-]{22}$/u);
export const analyticsKind = z.enum(['page', 'form_view']);
export const analyticsDevice = z.enum(['mobile', 'tablet', 'desktop']);
export const analyticsChannel = z.enum([
  'paid',
  'email',
  'campaign',
  'search',
  'social',
  'referral',
  'direct',
  'unknown',
]);
const rawTag = z.string().max(200).optional();
/** Campaign tags as the browser read them; the server normalises them again. */
export const campaignTags = z.strictObject({
  source: rawTag,
  medium: rawTag,
  campaign: rawTag,
  content: rawTag,
  term: rawTag,
});
/**
 * A browser's restricted deletion credential: 256 random bits, made by the tracking script only
 * after consent, one per visitor. It can only ask for that visitor's past analytics to be deleted:
 * it is never a visitor or visit reference, so it can't identify, restore or link visits. The
 * server keeps only its SHA-256 digest.
 */
export const analyticsDeletionKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
/** Milliseconds since a visit began, as its browser counts them. The server works out the time. */
const sinceVisitBegan = z.number().int().min(0).max(8_640_000_000);
/**
 * One request from the tracking script: a few events of one visit. Every request says how the
 * visit arrived, so a lost first one doesn't lose that.
 */
const analyticsMessage = z.strictObject({
  v: z.literal(2),
  visitor: analyticsReference,
  session: analyticsReference,
  /**
   * Registers the visitor's deletion credential. Only a registration carries it: a request with the
   * visit's first event and no other, sent again a few times until the server confirms. With any
   * other event it is refused. Nothing is kept of a visitor without one.
   */
  deletionKey: analyticsDeletionKey.optional(),
  /** How the visit arrived. The first that the server gets is kept. */
  start: z.strictObject({
    landingPath: z.string().max(2_048),
    /** The referring site's host name only. */
    referrer: z.string().max(253).optional(),
    utm: campaignTags.optional(),
    device: analyticsDevice.optional(),
  }),
  /** When it was sent. */
  sent: sinceVisitBegan,
  /**
   * The same by the device's own date, in milliseconds since 1970. It isn't kept. A message that is
   * too old, or whose device is that far out, is refused: see `longestHeldMs` in ingest.service.ts.
   */
  at: z.number().int().min(0).max(8_640_000_000_000_000),
  /** The device's clock and the browser's steady timer disagreed during the visit. */
  unsure: z.literal(true).optional(),
  events: z
    .array(
      z.strictObject({
        id: analyticsReference,
        kind: z.literal('page'),
        path: z.string().max(2_048),
        /** Counted by all tabs of a visit together: it decides the order, not the clock. */
        n: z.number().int().min(1).max(1_000_000),
        t: sinceVisitBegan,
      }),
    )
    .min(1)
    .max(50),
});
export const analyticsBatch = analyticsMessage.refine(
  ({ deletionKey, events: [first, ...others] }) =>
    deletionKey === undefined || (first?.n === 1 && others.length === 0),
  { path: ['deletionKey'], error: 'Only the registration of a visit may carry the deletion key.' },
);
/**
 * The visitor withdrew their consent: these visits end now, and nothing more is added or tied to
 * them. It holds only their references, and can be sent again until it is confirmed.
 */
export const analyticsWithdrawal = z.strictObject({
  v: z.literal(2),
  sessions: z.array(analyticsReference).min(1).max(20),
});
/**
 * `nithly('forget')`: delete the past analytics these deletion credentials cover, before or after
 * the visitor withdrew consent. Each credential works once. Scripts from before version 2, which
 * browsers may still keep, can ask as well.
 */
export const analyticsForget = z.strictObject({
  v: z.literal([1, 2]),
  keys: z.array(analyticsDeletionKey).min(1).max(10),
});
/**
 * A reference to the visit someone is in, made at the moment they send a form, after their consent
 * was read. It works once, for two minutes. It has three parts: which visit (72 random bits), when
 * it was made (tenths of a second since the visit began), and what tells it from the next one.
 */
export const visitReference = analyticsReference;
export const visitReferenceParts = { visit: 12, made: 5, once: 5 } as const;

/**
 * How a submission arrived, without identifiers. Accepted, so integrations that send it keep
 * working, and not used: a source is recorded only from a visit the visitor agreed to.
 */
export const arrivalContext = z.strictObject({
  utm: campaignTags.optional(),
  landingPath: z.string().max(2_048).optional(),
  referrer: z.string().max(253).optional(),
});
/**
 * Optional attribution sent with an API submission: the reference that `nithly('session')` gave as
 * the person sent it. An invalid, late or repeated one is ignored, never refused, and so is
 * `context`.
 */
export const submissionAttribution = z.strictObject({
  session: visitReference.optional(),
  context: arrivalContext.optional(),
});

const analyticsCount = z.number().int().nonnegative();
const reportWebsites = z
  .array(z.strictObject({ id, name: z.string(), archived: z.boolean() }))
  .max(reportWebsitesLimit);
const namedCounts = <Key extends string, Value extends z.ZodType>(key: Key, value: Value) =>
  z
    .array(
      z.strictObject({ [key]: value, count: analyticsCount } as Record<Key, Value> & {
        count: typeof analyticsCount;
      }),
    )
    .max(reportRowsLimit);

/**
 * A campaign name as links carry it, and the campaign it belongs to. `record` is null when it
 * belongs to none, and always null for someone who can't see campaigns.
 */
const campaignCounts = z
  .array(
    z.strictObject({
      campaign: z.string(),
      count: analyticsCount,
      record: z.strictObject({ id, name: z.string() }).nullable(),
    }),
  )
  .max(reportRowsLimit);

export const trafficReportQuery = z.strictObject(reportQuery).superRefine(periodRules);
/** Visits from production environments that consented to analytics. */
export const trafficReport = z.strictObject({
  timeZone: z.string(),
  from: z.iso.date(),
  to: z.iso.date(),
  interval: z.enum(['day', 'month']),
  visitors: analyticsCount,
  sessions: analyticsCount,
  pageViews: analyticsCount,
  /**
   * The conversion rate of tracked visits is `converted` ÷ `measured`: different visits in which
   * at least one response still counts, never the number of responses. `measured` leaves out
   * visits from before `availability.rate` begins, so it can be less than `sessions`.
   */
  conversion: z.strictObject({ measured: analyticsCount, converted: analyticsCount }),
  availability: z.strictObject(visitAvailability),
  /**
   * The day from which one visit covers all tabs of a browser, when the period also has visits
   * from before, when each tab counted as its own. Otherwise null.
   */
  sharedVisitsFrom: z.iso.date().nullable(),
  gaps: visitGaps,
  /** When some may be missing, and nobody can tell. They change nothing else in the report. */
  possibleGaps: visitGaps,
  series: z
    .array(
      z.strictObject({ start: z.iso.date(), sessions: analyticsCount, pageViews: analyticsCount }),
    )
    .max(reportDailyDaysLimit),
  landingPages: namedCounts('path', z.string()),
  channels: namedCounts('channel', analyticsChannel),
  sources: namedCounts('source', z.string()),
  campaigns: campaignCounts,
  devices: namedCounts('device', analyticsDevice),
  websites: reportWebsites,
});

export const attributionReportQuery = z
  .strictObject({ ...conversionQuery, model: attributionModel.default('converting') })
  .superRefine(periodRules);
/** Counted conversions by where they came from, under one model. */
export const attributionReport = z.strictObject({
  timeZone: z.string(),
  from: z.iso.date(),
  to: z.iso.date(),
  model: attributionModel,
  total: analyticsCount,
  /** Conversions with no source: no consent and no arrival context, or from before attribution. */
  unattributed: z.strictObject({ noSource: analyticsCount, notRecorded: analyticsCount }),
  channels: namedCounts('channel', analyticsChannel),
  sources: namedCounts('source', z.string()),
  campaigns: campaignCounts,
  landingPages: namedCounts('path', z.string()),
  /**
   * Conversions linked to a consented visit. One visit can have several, so this isn't what the
   * conversion rate uses: see `conversion` in the traffic report.
   */
  trackedConversions: analyticsCount,
  /** As in the traffic report. A response sent then may have no source because of it. */
  gaps: visitGaps,
  websites: reportWebsites,
});

/**
 * Why analytics, or part of it, isn't working for a website, so its panel can say exactly why:
 * switched off for this deployment, no public host to serve the script, no verified domain
 * (production events are refused), or the website is archived. The two about arrival context
 * are from earlier servers.
 */
export const analyticsProblem = z.enum([
  'switched_off',
  'no_public_host',
  'arrival_context_off',
  'website_analytics_off',
  'website_arrival_context_off',
  'no_verified_domain',
  'website_archived',
]);
/** How many beginnings of addresses a website can have hidden. */
export const hiddenPathsLimit = 20;
/** The beginning of a page's address, such as `/staff`. What comes after it isn't recorded. */
const hiddenPath = z.string().trim().min(1).max(200);
/** `check` changes nothing: it says what `add` would do. Adding or removing one again is the same. */
export const changeHiddenPaths = z.strictObject({
  action: z.enum(['check', 'add', 'remove']),
  path: hiddenPath,
});
export const hiddenPathsChange = z.strictObject({
  /** As it is kept: cleaned the way recorded addresses are. */
  path: z.string(),
  /** All of the website's, after the change. */
  hiddenPaths: z.array(z.string()).max(hiddenPathsLimit),
  /** Which pages among the latest events it would hide, as they were recorded. */
  recentPages: z.array(z.string()).max(20),
  /** Pages that campaigns use and that count no more visits with it, for who can see campaigns. */
  campaignPages: z.array(z.string()).max(100),
});
/** A website's own analytics choices, made by its owners. On unless switched off. */
export const websiteAnalyticsSettings = z.strictObject({
  /** Count this website's visits. */
  enabled: z.boolean(),
  /** Retired, and without effect: sources come only from visits with consent. */
  arrivalContext: z.boolean(),
});
/** A website's analytics: its tracking IDs, install status, today's use and recent events. */
export const websiteAnalytics = z.strictObject({
  enabled: z.boolean(),
  arrivalContext: z.boolean(),
  /** The website's own switches; `enabled` and `arrivalContext` above are what is in force. */
  settings: websiteAnalyticsSettings,
  hiddenPaths: z.array(z.string()).max(hiddenPathsLimit),
  problems: z.array(analyticsProblem).max(analyticsProblem.options.length),
  scriptUrl: z.url().nullable(),
  environments: z
    .array(
      z.strictObject({
        environment: responseEnvironment,
        trackingId: id,
        installed: z.boolean(),
        lastEventAt: z.iso.datetime().nullable(),
        usage: z.strictObject({
          day: z.iso.date(),
          /** Events, like the limit. */
          accepted: analyticsCount,
          limit: analyticsCount,
          /** When the count begins again. */
          resetsAt: z.iso.datetime(),
          /** Messages, each with one or more events; only `quota` counts events. */
          rejected: z.strictObject({
            origin: analyticsCount,
            rate: analyticsCount,
            quota: analyticsCount,
            invalid: analyticsCount,
            bot: analyticsCount,
            disabled: analyticsCount,
          }),
        }),
        /** Of the last 30 days (UTC), those on which some events weren't taken in. */
        missedDays: z.array(z.iso.date()).max(31),
        /** Those on which some may not have been: many refused, from a few addresses. */
        doubtedDays: z.array(z.iso.date()).max(31),
        recent: z
          .array(
            z.strictObject({
              at: z.iso.datetime(),
              kind: analyticsKind,
              path: z.string(),
              channel: analyticsChannel,
            }),
          )
          .max(20),
      }),
    )
    .max(2),
});
export type AnalyticsBatch = z.infer<typeof analyticsBatch>;
export type AnalyticsChannel = z.infer<typeof analyticsChannel>;
export type ArrivalContext = z.infer<typeof arrivalContext>;
export type CampaignTags = z.infer<typeof campaignTags>;
export type TrafficReport = z.infer<typeof trafficReport>;
export type TrafficReportQuery = z.infer<typeof trafficReportQuery>;
export type AttributionReport = z.infer<typeof attributionReport>;
export type AttributionReportQuery = z.infer<typeof attributionReportQuery>;
export type WebsiteAnalytics = z.infer<typeof websiteAnalytics>;
export type AnalyticsProblem = z.infer<typeof analyticsProblem>;
export type WebsiteAnalyticsSettings = z.infer<typeof websiteAnalyticsSettings>;
export type ChangeHiddenPaths = z.infer<typeof changeHiddenPaths>;
export type HiddenPathsChange = z.infer<typeof hiddenPathsChange>;
