import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  analyticsRetentionDefaults,
  collectionBlockers,
  retentionDefaults,
  saveAnalyticsRetention,
  type saveContactRetention,
  savePrivacyDetails,
  savePrivacyRetention,
  type CollectionHold,
  type PrivacySettingsView,
} from '@nithly/contracts';
import { MongoServerError, type ClientSession } from 'mongodb';
import type { z } from 'zod';
import { ApiException } from '../../common/http.js';
import { UsersRepository } from '../../core/users.repository.js';
import {
  type CollectionAction,
  type CollectionDecision,
  type CollectionReason,
  collectionReasons,
  WorkspacesRepository,
} from '../../core/workspaces.repository.js';
import { Database } from '../../database/database.js';
import { AccessService } from '../../platform/access/access.service.js';
import { crossTenant, systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditRepository } from '../../platform/audit/audit.repository.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { collectionStateOf } from './collection-state.js';
import { PrivacyRepository, type PrivacySettings } from './privacy.repository.js';

const staleRefusal = () =>
  new ApiException(
    409,
    'stale_privacy',
    'These privacy settings changed since you opened them. Reload the page and try again.',
  );

/** Refuses an operator request without changing anything. */
export class ApprovalRefused extends Error {}

/**
 * Support's decisions on a workspace's collection: which hold each applies from, and what it
 * leaves. None of them can make a workspace eligible on its own: the requirements still apply.
 */
const transitions = {
  flag: { from: [null, 'rejected'], to: 'review' },
  approve: { from: ['review', 'rejected'], to: null },
  reject: { from: ['review'], to: 'rejected' },
  suspend: { from: [null, 'review', 'rejected'], to: 'suspended' },
  restore: { from: ['suspended'], to: null },
} as const satisfies Record<
  Exclude<CollectionAction, 'migrate'>,
  { from: readonly (CollectionHold | null)[]; to: CollectionHold | null }
>;
export type SupportAction = keyof typeof transitions;
const auditActions = {
  flag: 'workspace.collection_flagged',
  approve: 'workspace.collection_review_approved',
  reject: 'workspace.collection_review_rejected',
  suspend: 'workspace.collection_suspended',
  restore: 'workspace.collection_restored',
  migrate: 'workspace.collection_suspended',
} as const;
const decisionsKept = 100;
const noteLength = 500;

/**
 * A workspace's privacy settings and collection standing: an optional privacy policy link, how
 * long responses and analytics are kept, and any support hold. Eligibility itself is
 * `collectionBlockers`, shared with intake. Legal agreements are completed at business onboarding,
 * outside Nithly; acceptances recorded before then stay on the settings, as history.
 */
@Injectable()
export class Privacy {
  constructor(
    private readonly workspacesRepository: WorkspacesRepository,
    private readonly privacyRepository: PrivacyRepository,
    private readonly usersRepository: UsersRepository,
    private readonly db: Database,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly auditRepository: AuditRepository,
  ) {}

  async get(orgId: string, userId: string): Promise<PrivacySettingsView> {
    return this.view(await this.access.require(orgId, userId, 'privacy.read'));
  }

  async saveDetails(
    orgId: string,
    userId: string,
    input: z.infer<typeof savePrivacyDetails>,
    request: string,
  ) {
    const { revision, privacyPolicyUrl } = input;
    const scope = await this.db.transaction(async (session) => {
      const { scope, previous } = await this.lock(session, orgId, userId, revision);
      const changed = (previous?.privacyPolicyUrl ?? null) !== privacyPolicyUrl;
      if (!changed) {
        return scope;
      }
      await this.write(
        session,
        { scope, userId, previous },
        privacyPolicyUrl ? { privacyPolicyUrl } : {},
        privacyPolicyUrl ? [] : ['privacyPolicyUrl'],
      );
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'privacy.details_changed',
        resource: { type: 'workspace', id: orgId },
        requestId: request,
        // Which setting changed, never its value.
        details: { privacyPolicyUrl: true },
      });
      return scope;
    });
    return this.view(scope);
  }

  async saveRetention(
    orgId: string,
    userId: string,
    input: z.infer<typeof savePrivacyRetention>,
    request: string,
  ) {
    const { revision, ...retention } = input;
    const scope = await this.db.transaction(async (session) => {
      const { scope, previous } = await this.lock(session, orgId, userId, revision);
      // Confirming the defaults counts as a change: it is the first explicit choice.
      if (
        previous?.retention &&
        previous.retention.acceptedDays === retention.acceptedDays &&
        previous.retention.spamDays === retention.spamDays &&
        previous.retention.testDays === retention.testDays
      ) {
        return scope;
      }
      await this.write(session, { scope, userId, previous }, { retention });
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'privacy.retention_changed',
        resource: { type: 'workspace', id: orgId },
        requestId: request,
        details: { ...retention },
      });
      return scope;
    });
    return this.view(scope);
  }

  /**
   * How long analytics keeps page views and visits. It applies to what is received afterwards:
   * what is stored keeps the expiry it was given, as with responses.
   */
  async saveAnalyticsRetention(
    orgId: string,
    userId: string,
    input: z.infer<typeof saveAnalyticsRetention>,
    request: string,
  ) {
    const { revision, pageViewDays, sessionDays } = input;
    const scope = await this.db.transaction(async (session) => {
      const { scope, previous } = await this.lock(session, orgId, userId, revision);
      const current = previous?.analyticsRetention;
      if (current?.pageViewDays === pageViewDays && current.sessionDays === sessionDays) {
        return scope;
      }
      await this.write(
        session,
        { scope, userId, previous },
        {
          analyticsRetention: { pageViewDays, sessionDays },
        },
      );
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'privacy.analytics_retention_changed',
        resource: { type: 'workspace', id: orgId },
        requestId: request,
        details: { pageViewDays, sessionDays },
      });
      return scope;
    });
    return this.view(scope);
  }

  /**
   * How long contacts are kept without activity; null keeps them until someone deletes them. It
   * applies to contacts already stored, from the next hourly sweep, which moves them to Recently
   * deleted. Responses and analytics keep their own periods.
   */
  async saveContactRetention(
    orgId: string,
    userId: string,
    { days, revision }: z.infer<typeof saveContactRetention>,
    request: string,
  ) {
    const scope = await this.db.transaction(async (session) => {
      const { scope, previous } = await this.lock(session, orgId, userId, revision);
      if ((previous?.contactRetentionDays ?? null) === days) {
        return scope;
      }
      await this.write(
        session,
        { scope, userId, previous },
        days === null ? {} : { contactRetentionDays: days },
        days === null ? ['contactRetentionDays'] : [],
      );
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'privacy.contact_retention_changed',
        resource: { type: 'workspace', id: orgId },
        requestId: request,
        details: { days },
      });
      return scope;
    });
    return this.view(scope);
  }

  /**
   * Support's decision on a workspace's collection: flag it for review, approve or reject a
   * review, suspend it or restore it, with a reason. Without `apply` it only reports what would
   * change. The workspace never sees the reason or the note.
   */
  async decide(input: {
    orgId: string;
    action: SupportAction;
    reason: CollectionReason;
    reference: string;
    operator: string;
    note?: string | undefined;
    apply: boolean;
  }) {
    if (!collectionReasons.includes(input.reason)) {
      throw new ApprovalRefused(`Choose a reason: ${collectionReasons.join(', ')}.`);
    }
    if (input.note && input.note.length > noteLength) {
      throw new ApprovalRefused(
        `Keep the note to ${noteLength} characters, with no personal data.`,
      );
    }
    // The operator names the workspace; support tools act on that one workspace only.
    const scope = systemScope(input.orgId, 'support_tool');
    const [organization, privacy] = await Promise.all([
      this.workspacesRepository.organizations(scope).findOne({ _id: input.orgId }),
      this.privacyRepository.privacySettings(scope).findOne({}),
    ]);
    if (!organization) {
      throw new ApprovalRefused('No workspace has that ID.');
    }
    const from = organization.collectionHold?.status ?? null;
    const { from: allowed, to } = transitions[input.action];
    if (!(allowed as readonly (CollectionHold | null)[]).includes(from)) {
      throw new ApprovalRefused(
        `A workspace ${from ? `with the hold "${from}"` : 'with no hold'} can't be given "${input.action}". No change was made.`,
      );
    }
    const blockersAfter = collectionBlockers(privacy, {
      ...collectionStateOf(organization),
      hold: to,
    });
    const summary = {
      workspace: organization._id,
      action: input.action,
      holdBefore: from,
      holdAfter: to,
      // Support decisions never satisfy requirements: what would still block real responses.
      blockersAfter,
      canCollectAfter: blockersAfter.length === 0,
    };
    if (!input.apply) {
      return summary;
    }
    await this.applyDecision(scope, from, to, {
      action: input.action,
      reason: input.reason,
      reference: input.reference,
      operator: input.operator,
      ...(input.note && { note: input.note }),
    });
    return summary;
  }

  /**
   * Moves workspaces from support approval to self-service activation. Approval records and audit
   * events stay as they are. A workspace whose approval support last withdrew becomes suspended,
   * so a past refusal never turns into eligibility; everything else needs no change. Without
   * `apply` it only reports.
   */
  async migrate(input: { operator: string; apply: boolean }) {
    const withdrawn = await this.auditRepository.auditEvents
      .aggregate<{ _id: string }>([
        {
          $match: {
            scope: 'workspace',
            action: { $in: ['workspace.collection_approved', 'workspace.collection_revoked'] },
          },
        },
        { $sort: { occurredAt: 1, _id: 1 } },
        { $group: { _id: '$orgId', last: { $last: '$action' } } },
        { $match: { last: 'workspace.collection_revoked' } },
      ])
      .toArray();
    const everyWorkspace = this.workspacesRepository.organizations(crossTenant('support_tool'));
    const candidates = await everyWorkspace
      .find(
        { _id: { $in: withdrawn.map(({ _id }) => _id) }, collectionHold: { $exists: false } },
        { projection: { _id: 1 } },
      )
      .toArray();
    const approvedBefore = await everyWorkspace.countDocuments({
      collectionApproval: { $exists: true },
    });
    const summary = {
      // Approved under the old model: kept as history; they collect once retention is confirmed.
      previouslyApproved: approvedBefore,
      // Approval withdrawn under the old model: these become suspended.
      toSuspend: candidates.map(({ _id }) => _id),
      changes: candidates.length,
    };
    if (input.apply) {
      for (const { _id } of candidates) {
        await this.applyDecision(systemScope(_id, 'support_tool'), null, 'suspended', {
          action: 'migrate',
          reason: 'migrated_revocation',
          reference: 'self-service-activation',
          operator: input.operator,
        });
      }
    }
    return summary;
  }

  /** Writes a hold change and its history, only if the hold is still what was read. */
  private async applyDecision(
    scope: WorkspaceScope,
    from: CollectionHold | null,
    to: CollectionHold | null,
    decision: Omit<CollectionDecision, 'from' | 'to' | 'at'>,
  ) {
    const { orgId } = scope;
    await this.db.transaction(async (session) => {
      const at = new Date();
      const result = await this.workspacesRepository.organizations(scope).updateOne(
        from
          ? { _id: orgId, 'collectionHold.status': from }
          : { _id: orgId, collectionHold: { $exists: false } },
        {
          ...(to
            ? {
                $set: {
                  collectionHold: {
                    status: to,
                    reason: decision.reason,
                    at,
                    operator: decision.operator,
                    reference: decision.reference,
                    ...(decision.note && { note: decision.note }),
                  },
                },
              }
            : { $unset: { collectionHold: true as const } }),
          $push: {
            collectionDecisions: {
              $each: [{ ...decision, from, to, at }],
              $slice: -decisionsKept,
            },
          },
          // Written as a lock: an intake committing at the same moment conflicts with this.
          $inc: { intakeSequence: 1 },
        },
        { session },
      );
      if (result.modifiedCount !== 1) {
        throw new ApprovalRefused('Something changed meanwhile. No change was made.');
      }
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: 'support',
        action: auditActions[decision.action],
        resource: { type: 'workspace', id: orgId },
        requestId: decision.reference,
        // Codes only: the note stays on the workspace record, for support.
        details: {
          action: decision.action,
          reason: decision.reason,
          from: from ?? 'none',
          to: to ?? 'none',
          operator: decision.operator,
        },
      });
    });
  }

  /** Checks the permission and the revision the page saw, holding both until commit. */
  private async lock(session: ClientSession, orgId: string, userId: string, revision: number) {
    const scope = await this.access.require(orgId, userId, 'privacy.manage', {
      session,
      lock: true,
    });
    const previous = await this.privacyRepository
      .privacySettings(scope)
      .findOneAndUpdate({}, { $inc: { lockSequence: 1 } }, { session, returnDocument: 'after' });
    if ((previous?.revision ?? 0) !== revision) {
      throw staleRefusal();
    }
    return { scope, previous };
  }

  private async write(
    session: ClientSession,
    {
      scope,
      userId,
      previous,
    }: { scope: WorkspaceScope; userId: string; previous: PrivacySettings | null },
    changes: Partial<PrivacySettings>,
    cleared: readonly ('privacyPolicyUrl' | 'contactRetentionDays')[] = [],
  ) {
    const now = new Date();
    const settings = this.privacyRepository.privacySettings(scope);
    if (!previous) {
      // Two first saves at once meet on the unique orgId index: the later one is stale.
      try {
        await settings.insertOne(
          {
            _id: randomUUID(),
            orgId: scope.orgId,
            revision: 1,
            updatedBy: userId,
            updatedAt: now,
            ...changes,
          },
          { session },
        );
      } catch (error) {
        if (error instanceof MongoServerError && error.code === 11000) {
          throw staleRefusal();
        }
        throw error;
      }
      return;
    }
    await settings.updateOne(
      { _id: previous._id },
      {
        $set: { ...changes, updatedBy: userId, updatedAt: now },
        $inc: { revision: 1 },
        ...(cleared.length > 0 && {
          $unset: Object.fromEntries(cleared.map((key) => [key, true as const])),
        }),
      },
      { session },
    );
  }

  private async view(scope: WorkspaceScope): Promise<PrivacySettingsView> {
    const [settings, organization] = await Promise.all([
      this.privacyRepository.privacySettings(scope).findOne({}),
      this.workspacesRepository
        .organizations(scope)
        .findOne({}, { projection: { collectionHold: 1 } }),
    ]);
    const people = await this.usersRepository.users
      .find(
        {
          _id: {
            $in: [settings?.updatedBy].filter((value): value is string => Boolean(value)),
          },
        },
        { projection: { email: 1, firstName: 1, lastName: 1 } },
      )
      .toArray();
    const person = (userId: string | undefined) => {
      const found = people.find(({ _id }) => _id === userId);
      if (!found) {
        return null;
      }
      const name = [found.firstName, found.lastName].filter(Boolean).join(' ').trim();
      return { id: found._id, name: name || null, email: found.email };
    };
    const blockers = collectionBlockers(settings, collectionStateOf(organization));
    const { acceptedDays, spamDays, testDays } = retentionDefaults;
    return {
      revision: settings?.revision ?? 0,
      details: { privacyPolicyUrl: settings?.privacyPolicyUrl ?? null },
      retention: settings?.retention ?? null,
      defaults: { acceptedDays, spamDays, testDays },
      hold: organization?.collectionHold?.status ?? null,
      analytics: {
        retention: { ...analyticsRetentionDefaults, ...settings?.analyticsRetention },
        defaults: { ...analyticsRetentionDefaults },
      },
      contactRetentionDays: settings?.contactRetentionDays ?? null,
      readiness: { ready: blockers.length === 0, blockers },
      updatedAt: settings?.updatedAt.toISOString() ?? null,
      updatedBy: person(settings?.updatedBy),
    };
  }
}
