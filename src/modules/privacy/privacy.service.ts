import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  collectionBlockers,
  retentionDefaults,
  saveAgreementDecision,
  savePrivacyDetails,
  savePrivacyRetention,
  workspaceAgreements,
  type CollectionHold,
  type PrivacySettingsView,
} from '@nithly/contracts';
import { MongoServerError, type ClientSession } from 'mongodb';
import type { z } from 'zod';
import { ApiException } from '../../common/http.js';
import { type Config, CONFIG } from '../../config/config.js';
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
import {
  type AgreementDecisionRecord,
  PrivacyRepository,
  type PrivacySettings,
} from './privacy.repository.js';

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
const agreementDecisionsKept = 200;
const noteLength = 500;

const agreementsChanged = () =>
  new ApiException(
    409,
    'stale_agreements',
    'The agreements changed since you opened this page. Reload it to see the current versions.',
  );

/**
 * A workspace's privacy settings and collection standing: who controls the data, how to reach
 * them, the privacy policy, how long responses are kept, the agreements accepted, and any support
 * hold. Eligibility itself is `collectionBlockers`, shared with intake.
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
    @Inject(CONFIG) private readonly config: Config,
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
    const { revision, ...details } = input;
    const scope = await this.db.transaction(async (session) => {
      const { scope, previous } = await this.lock(session, orgId, userId, revision);
      const changed = (['controllerName', 'privacyEmail', 'privacyPolicyUrl'] as const).filter(
        (key) => (previous?.[key] ?? null) !== details[key],
      );
      if (changed.length === 0) {
        return scope;
      }
      const { privacyPolicyUrl, ...required } = details;
      await this.write(
        session,
        { scope, userId, previous },
        privacyPolicyUrl ? { ...required, privacyPolicyUrl } : required,
        privacyPolicyUrl ? [] : ['privacyPolicyUrl'],
      );
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'privacy.details_changed',
        resource: { type: 'workspace', id: orgId },
        requestId: request,
        // Which settings changed, never their values.
        details: Object.fromEntries(changed.map((key) => [key, true])),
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
   * An owner's decision on the published Terms and processing agreement. Accepting needs a
   * verified email. A rejection is recorded for follow-up and never suspends collection: an
   * earlier acceptance keeps the workspace eligible.
   */
  async decideAgreements(
    orgId: string,
    userId: string,
    input: z.infer<typeof saveAgreementDecision>,
    request: string,
  ) {
    const current = this.config.agreements;
    const scope = await this.db.transaction(async (session) => {
      // Permission first: a stranger learns nothing about the workspace or the agreements.
      const { scope, previous } = await this.lock(session, orgId, userId, input.revision);
      if (
        !current ||
        current.termsVersion !== input.termsVersion ||
        current.dpaVersion !== input.dpaVersion
      ) {
        throw agreementsChanged();
      }
      const user = await this.usersRepository.users.findOne(
        { _id: userId },
        { session, projection: { emailVerifiedAt: 1 } },
      );
      if (input.decision === 'accepted' && !user?.emailVerifiedAt) {
        throw new ApiException(
          422,
          'email_unverified',
          'Verify your email address before accepting the agreements.',
        );
      }
      const latest = previous?.agreementDecisions?.at(-1);
      if (
        latest?.termsVersion === input.termsVersion &&
        latest.dpaVersion === input.dpaVersion &&
        latest.decision === input.decision
      ) {
        return scope;
      }
      const now = new Date();
      const record = {
        termsVersion: input.termsVersion,
        dpaVersion: input.dpaVersion,
        decision: input.decision,
        at: now,
        by: userId,
      };
      await this.writeAgreement(session, { scope, userId, previous, now }, record);
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action:
          input.decision === 'accepted'
            ? 'privacy.agreements_accepted'
            : 'privacy.agreements_rejected',
        resource: { type: 'workspace', id: orgId },
        requestId: request,
        details: { termsVersion: input.termsVersion, dpaVersion: input.dpaVersion },
      });
      return scope;
    });
    return this.view(scope);
  }

  /**
   * Accepts the published agreements for a workspace while it is created, in the transaction that
   * creates it: the same record and audit event as accepting them on the Privacy page.
   */
  async acceptForNewWorkspace(
    session: ClientSession,
    scope: WorkspaceScope,
    userId: string,
    input: z.infer<typeof workspaceAgreements>,
    request: string,
  ) {
    const current = this.config.agreements;
    if (
      !current ||
      current.termsVersion !== input.termsVersion ||
      current.dpaVersion !== input.dpaVersion
    ) {
      throw agreementsChanged();
    }
    const user = await this.usersRepository.users.findOne(
      { _id: userId },
      { session, projection: { emailVerifiedAt: 1 } },
    );
    if (!user?.emailVerifiedAt) {
      throw new ApiException(
        422,
        'email_unverified',
        'Verify your email address before accepting the agreements.',
      );
    }
    const now = new Date();
    const record: AgreementDecisionRecord = {
      termsVersion: input.termsVersion,
      dpaVersion: input.dpaVersion,
      decision: 'accepted',
      at: now,
      by: userId,
    };
    await this.writeAgreement(session, { scope, userId, previous: null, now }, record);
    await this.audit.record(session, {
      scope: 'workspace',
      orgId: scope.orgId,
      actorUserId: userId,
      action: 'privacy.agreements_accepted',
      resource: { type: 'workspace', id: scope.orgId },
      requestId: request,
      details: { termsVersion: input.termsVersion, dpaVersion: input.dpaVersion },
    });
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
      ...collectionStateOf(organization, privacy, this.config),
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

  /** Workspaces whose latest decision on the agreements is a rejection, for support follow-up. */
  async agreementRejections() {
    const rows = await this.privacyRepository
      .privacySettings(crossTenant('support_tool'))
      .aggregate<{ orgId: string; latest: AgreementDecisionRecord }>([
        { $match: { 'agreementDecisions.decision': 'rejected' } },
        { $project: { _id: 0, orgId: 1, latest: { $arrayElemAt: ['$agreementDecisions', -1] } } },
        { $match: { 'latest.decision': 'rejected' } },
        { $sort: { 'latest.at': -1 } },
        { $limit: 1_000 },
      ])
      .toArray();
    return rows.map(({ orgId, latest }) => ({
      workspace: orgId,
      termsVersion: latest.termsVersion,
      dpaVersion: latest.dpaVersion,
      rejectedAt: latest.at.toISOString(),
      current:
        latest.termsVersion === this.config.agreements?.termsVersion &&
        latest.dpaVersion === this.config.agreements.dpaVersion,
    }));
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
      // Approved under the old model: kept as history; they collect once the agreements are accepted.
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

  /** Records an agreement decision; an acceptance becomes what eligibility rests on. */
  private async writeAgreement(
    session: ClientSession,
    {
      scope,
      userId,
      previous,
      now,
    }: { scope: WorkspaceScope; userId: string; previous: PrivacySettings | null; now: Date },
    record: AgreementDecisionRecord,
  ) {
    const settings = this.privacyRepository.privacySettings(scope);
    const accepted = record.decision === 'accepted' ? { agreementsAccepted: record } : {};
    if (!previous) {
      try {
        await settings.insertOne(
          {
            _id: randomUUID(),
            orgId: scope.orgId,
            revision: 1,
            updatedBy: userId,
            updatedAt: now,
            agreementDecisions: [record],
            ...accepted,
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
        $set: { ...accepted, updatedBy: userId, updatedAt: now },
        $push: { agreementDecisions: { $each: [record], $slice: -agreementDecisionsKept } },
        $inc: { revision: 1 },
      },
      { session },
    );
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
    cleared: readonly 'privacyPolicyUrl'[] = [],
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
    const accepted = settings?.agreementsAccepted ?? null;
    const latest = settings?.agreementDecisions?.at(-1) ?? null;
    const people = await this.usersRepository.users
      .find(
        {
          _id: {
            $in: [settings?.updatedBy, accepted?.by, latest?.by].filter((value): value is string =>
              Boolean(value),
            ),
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
    const record = (value: AgreementDecisionRecord | null) =>
      value && {
        termsVersion: value.termsVersion,
        dpaVersion: value.dpaVersion,
        decision: value.decision,
        at: value.at.toISOString(),
        by: person(value.by),
      };
    const current = this.config.agreements;
    const blockers = collectionBlockers(
      settings,
      collectionStateOf(organization, settings, this.config),
    );
    const { acceptedDays, spamDays, testDays } = retentionDefaults;
    return {
      revision: settings?.revision ?? 0,
      details:
        settings?.controllerName && settings.privacyEmail
          ? {
              controllerName: settings.controllerName,
              privacyEmail: settings.privacyEmail,
              privacyPolicyUrl: settings.privacyPolicyUrl ?? null,
            }
          : null,
      retention: settings?.retention ?? null,
      defaults: { acceptedDays, spamDays, testDays },
      hold: organization?.collectionHold?.status ?? null,
      agreements: {
        current,
        accepted: record(accepted),
        latest: record(latest),
        // An earlier acceptance and no decision yet on what's published now. Never a blocker.
        updatePending: Boolean(
          current &&
          accepted &&
          (latest?.termsVersion !== current.termsVersion ||
            latest.dpaVersion !== current.dpaVersion),
        ),
      },
      readiness: { ready: blockers.length === 0, blockers },
      updatedAt: settings?.updatedAt.toISOString() ?? null,
      updatedBy: person(settings?.updatedBy),
    };
  }
}
