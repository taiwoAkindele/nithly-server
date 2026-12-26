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

export * from './forms.js';
export * from './hostname.js';

export const apiBase = '/api/v1';
export const id = z.uuid();
export const email = z.email().max(254);
export const role = z.enum(['owner', 'member']);

/**
 * Every workspace capability has a name. Code checks permissions, never roles, so a new
 * role (such as Administrator) is a change to `rolePermissions` alone.
 */
export const permissions = [
  'workspace.read',
  'workspace.update',
  'members.read',
  'members.invite',
  'members.remove',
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
] as const;
export const permission = z.enum(permissions);
export type Role = z.infer<typeof role>;
export type Permission = z.infer<typeof permission>;
export const rolePermissions = {
  owner: permissions,
  // Members see form definitions and conversion counts but no personal data. Reading, exporting
  // and deleting responses, and privacy settings, stay with owners until the role model grows.
  member: ['workspace.read', 'members.read', 'websites.read', 'forms.read', 'reports.read'],
} as const satisfies Record<Role, readonly Permission[]>;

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
});

export const invitationDirectoryRow = z.strictObject({
  id,
  email,
  role: z.literal('member'),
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
    'stale_agreements',
    'email_unverified',
    'form_changed',
    'attempt_expired',
    'submission_conflict',
    'export_too_large',
    'response_restricted',
    'too_many_records',
    'rate_limited',
    'unavailable',
    'internal',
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
export const agreementVersion = z.string().trim().min(1).max(64);
/** The versions of Nithly's Terms of Service and Privacy Policy a person agreed to and read. */
export const accountAgreements = z.strictObject({
  termsVersion: agreementVersion,
  privacyVersion: agreementVersion,
});
/** The versions of the Terms and processing agreement an owner accepts for a new workspace. */
export const workspaceAgreements = z.strictObject({
  termsVersion: agreementVersion,
  dpaVersion: agreementVersion,
});
/**
 * What Nithly has published, for pages shown before there is a session or a workspace: sign-up
 * needs `account`, a new workspace `workspace`. Null until that pair is published.
 */
export const publishedAgreements = z.strictObject({
  account: accountAgreements.extend({ termsUrl: z.url(), privacyUrl: z.url() }).nullable(),
  workspace: workspaceAgreements.extend({ termsUrl: z.url(), dpaUrl: z.url() }).nullable(),
});
const passwordLink = z.strictObject({
  token: z.base64url().length(43),
  password: z.string().min(15).max(128),
});
/** Creating an account agrees to the published Terms and confirms the Privacy Policy was read. */
export const confirmRegistrationLink = passwordLink.extend({ agreements: accountAgreements });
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
  /** Accepts the published agreements for the new workspace, as its owner. */
  agreements: workspaceAgreements.optional(),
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
export const inviteMember = z.strictObject({ email: email.trim().toLowerCase() });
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
  passwordLink.extend({ mode: z.literal('new'), agreements: accountAgreements }),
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
export type PublishedAgreements = z.infer<typeof publishedAgreements>;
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

/** The longest period one list or export covers, and the most rows one export holds. */
export const responseRangeDaysLimit = 366;
export const responseExportRowLimit = 10_000;
/** Responses past this many from the newest can't be paged to; narrow the period instead. */
export const responseDepthLimit = 10_000;
export const responseEnvironment = z.enum(['production', 'development']);
export const responseStatus = z.enum(['accepted', 'spam']);
export const apiKeyEnvironment = z.enum(['production', 'development']);
export const createApiKey = z.strictObject({
  name: z.string().trim().min(1).max(60),
  environment: apiKeyEnvironment,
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
});
/** Deleting everything for one address: the address is typed again to confirm. */
export const deletePersonalData = personalDataQuery.extend({
  confirm: z.string().trim().toLowerCase().max(254),
});
export const personalDataDeleted = z.strictObject({ deleted: z.number().int().nonnegative() });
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

export const agreementDecision = z.enum(['accepted', 'rejected']);
export const agreementRecord = z.strictObject({
  termsVersion: agreementVersion,
  dpaVersion: agreementVersion,
  decision: agreementDecision,
  at: z.iso.datetime(),
  by: websitePerson.nullable(),
});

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
  agreements: z.strictObject({
    /** The versions Nithly has published, or null before any are. */
    current: z
      .strictObject({
        termsVersion: agreementVersion,
        termsUrl: z.url(),
        dpaVersion: agreementVersion,
        dpaUrl: z.url(),
        summary: z.string().nullable(),
      })
      .nullable(),
    /** The last versions accepted, which is what eligibility rests on. */
    accepted: agreementRecord.nullable(),
    /** The latest decision on any version, accepted or rejected. */
    latest: agreementRecord.nullable(),
    /** Newer versions are published and the workspace hasn't decided on them yet. */
    updatePending: z.boolean(),
  }),
  readiness: collectionReadiness,
  updatedAt: z.iso.datetime().nullable(),
  updatedBy: websitePerson.nullable(),
});
export const savePrivacyDetails = privacyDetails.extend({
  revision: z.number().int().nonnegative(),
});
/** An owner's decision on the published Terms and processing agreement. */
export const saveAgreementDecision = z.strictObject({
  termsVersion: agreementVersion,
  dpaVersion: agreementVersion,
  decision: agreementDecision,
  revision: z.number().int().nonnegative(),
});
export const savePrivacyRetention = privacyRetention.extend({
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
export const reportingSettings = z.strictObject({ reportingTimeZone: z.string() });
export const saveReportingSettings = z.strictObject({ reportingTimeZone });

/** Up to this many days a report counts by day; longer periods count by month. */
export const reportDailyDaysLimit = 92;
/** The most websites and forms a report lists by name; the rest are summed. */
export const reportRowsLimit = 100;
/** The most websites offered as a filter. */
export const reportWebsitesLimit = 500;

const calendarDay = (date: string) => {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  return Date.UTC(year, month - 1, day) / 86_400_000;
};
/**
 * A period of whole days in the reporting time zone, both ends included, at most a year: either
 * `from` and `to`, or the last `days` days including today. With neither, the last 30 days.
 */
export const conversionReportQuery = z
  .strictObject({
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    days: z.coerce.number().int().min(1).max(responseRangeDaysLimit).optional(),
    websiteId: id.optional(),
  })
  .refine(({ from, to, days }) => days === undefined || (from === undefined && to === undefined), {
    message: 'Choose either a number of days or dates.',
    path: ['days'],
  })
  .refine(({ from, to }) => (from === undefined) === (to === undefined), {
    message: 'Choose both a start and an end date.',
    path: ['from'],
  })
  .refine(({ from, to }) => !from || !to || from <= to, {
    message: 'The end date is before the start date.',
    path: ['to'],
  })
  .refine(
    ({ from, to }) => !from || !to || calendarDay(to) - calendarDay(from) < responseRangeDaysLimit,
    { message: 'Choose a period of at most a year.', path: ['to'] },
  );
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
