import { z } from 'zod';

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
] as const;
export const permission = z.enum(permissions);
export type Role = z.infer<typeof role>;
export type Permission = z.infer<typeof permission>;
export const rolePermissions = {
  owner: permissions,
  member: ['workspace.read', 'members.read', 'websites.read'],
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
export const confirmRegistrationLink = z.strictObject({
  token: z.base64url().length(43),
  password: z.string().min(15).max(128),
});
export const completedRegistration = z.strictObject({
  ok: z.literal(true),
  inviteId: id.optional(),
});
export const requestPasswordReset = z.strictObject({
  email: accountEmail,
  inviteId: id.optional(),
});
export const confirmPasswordReset = confirmRegistrationLink;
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
  newPassword: confirmRegistrationLink.shape.password,
});
export const createOrganization = z.strictObject({
  name: z.string().trim().min(2).max(100),
  operationId: id,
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
export const invitationProof = confirmRegistrationLink.pick({ token: true });
export const invitationResponsePreview = invitationPreview.extend({
  passwordMode: z.enum(['new', 'existing']),
});
export const joinInvitedOrganization = z.discriminatedUnion('mode', [
  confirmRegistrationLink.extend({ mode: z.literal('new') }),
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
