import type { Membership } from '../../core/workspaces.repository.js';

/**
 * Tenant scopes: proof that the code holding one may touch one workspace's data.
 *
 * Repositories of workspace data take a scope, never a bare workspace ID, and apply its filter
 * themselves, so a query can't forget the workspace or name another one. A scope can't be made
 * from an ID a caller supplies: the constructor is private, and each kind has one origin.
 *
 * - A member's scope comes only from AccessService.require, after it has confirmed the caller's
 *   membership and the permission the operation needs.
 * - A system scope comes from trusted stored data: a job's workspace, or the workspace of a
 *   published form resolved from its public identifier. Its reason is one of a fixed list.
 * - A cross-tenant scope is for the few reads and sweeps that span workspaces by design (a
 *   retention sweep, a public form lookup, domain uniqueness). Its reason is one of a fixed list,
 *   reviewed in code and in docs/architecture.md.
 */
export type SystemReason =
  /** Server intake for the workspace of an authenticated API key. */
  | 'api_key'
  /** Analytics ingest for the workspace of a tracking ID's website environment. */
  | 'analytics'
  /** A background job, scoped to the workspace stored on it when it was queued. */
  | 'job'
  /** Public intake for a published form, scoped to the form's own workspace. */
  | 'public_form'
  /** A support script acting on one workspace an operator named. */
  | 'support_tool'
  /** Creating a workspace and its owner's membership, before anyone is a member. */
  | 'workspace_creation'
  /** Previewing, accepting or rejecting an invitation, scoped to the invitation's workspace. */
  | 'invitation'
  /** What the email provider reports, for the workspace named on the email it is about. */
  | 'email_report'
  /** A link in an email, scoped to the workspace that its proof names. */
  | 'email_link'
  /** Finishing a deletion that a member asked for, in the workspace of their request. */
  | 'deletion'
  /** Putting right one workspace that a restored backup, or the safety ledger, names. */
  | 'recovery';

export type CrossTenantReason =
  /** Finding an API key by its verifier before its workspace is known. */
  | 'api_key_lookup'
  /** Finishing what visitors asked to have deleted from their analytics, in every workspace. */
  | 'visit_deletion'
  /** Finding a website environment by its tracking ID, before its workspace is known. */
  | 'tracking_lookup'
  /** Finding a published form by its public identifier, before its workspace is known. */
  | 'public_form_lookup'
  /** A verified domain belongs to one workspace only; checking that reads all of them. */
  | 'verified_domain_uniqueness'
  /** The signed-in person's own memberships, across the workspaces they belong to. */
  | 'own_memberships'
  /** An invitation link, found by its identifier before the invitee is a member. */
  | 'invitation_link'
  /** A link that confirms a reply address, found by its proof before its workspace is known. */
  | 'reply_address_link'
  /** A single-use download, found by its secret; the caller's permission is checked next. */
  | 'export_ticket'
  /** The hourly retention sweep, across every workspace. */
  | 'retention_sweep'
  /** The hourly check for responses whose contact was never made, across every workspace. */
  | 'contacts_reconcile'
  /** The hourly check that visits agree with the responses sent in them, across every workspace. */
  | 'visits_reconcile'
  /** Counting emails that are stuck and workspaces that are held, for monitoring. */
  | 'email_health'
  /** Copying to the safety ledger who asked which business to stop its emails. */
  | 'ledger_copy'
  /** Putting a restored database right, in every workspace. */
  | 'recovery'
  /** Which workspaces are held, when deciding about everyone's email or an owner's new workspace. */
  | 'email_protection'
  /** The hourly check that responses ran the workflows they should have, across every workspace. */
  | 'automation_reconcile'
  /** A support script that scans every workspace (counting, cleaning up). */
  | 'support_tool';

const issuing = Symbol('issuing a scope');

export class WorkspaceScope {
  private constructor(
    readonly orgId: string,
    readonly actor:
      | { kind: 'member'; userId: string; membership: Membership }
      | { kind: 'system'; reason: SystemReason },
    key: symbol,
  ) {
    if (key !== issuing) {
      throw new Error('Scopes are issued by AccessService or systemScope only.');
    }
  }

  /** The member it was issued to; refuses a system scope. */
  get membership() {
    if (this.actor.kind !== 'member') {
      throw new Error('This scope belongs to a system process, not a member.');
    }
    return this.actor.membership;
  }

  /** @internal AccessService only (lint-enforced). */
  static forMember(membership: Membership) {
    return new WorkspaceScope(
      membership.orgId,
      { kind: 'member', userId: membership.userId, membership },
      issuing,
    );
  }

  /** @internal System origins only (lint-enforced). */
  static forSystem(orgId: string, reason: SystemReason) {
    if (!orgId) {
      throw new Error('A system scope needs the workspace its trusted record names.');
    }
    return new WorkspaceScope(orgId, { kind: 'system', reason }, issuing);
  }
}

export class CrossTenantScope {
  private constructor(
    readonly reason: CrossTenantReason,
    key: symbol,
  ) {
    if (key !== issuing) {
      throw new Error('Cross-tenant scopes are issued by crossTenant only.');
    }
  }

  /** @internal crossTenant only. */
  static issue(reason: CrossTenantReason) {
    return new CrossTenantScope(reason, issuing);
  }
}

/** A system process's scope for one workspace named by a trusted record. */
export const systemScope = (orgId: string, reason: SystemReason) =>
  WorkspaceScope.forSystem(orgId, reason);

/** Access across workspaces, for one of the reviewed reasons. */
export const crossTenant = (reason: CrossTenantReason) => CrossTenantScope.issue(reason);

/** A record's workspace didn't match the scope: a defect, never a user error. */
export class ScopeViolation extends Error {
  constructor() {
    super('A query named a workspace outside its scope.');
    this.name = 'ScopeViolation';
  }
}
