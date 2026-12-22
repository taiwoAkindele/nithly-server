import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, Injectable, Module, Param, Put, Req, Res } from '@nestjs/common';
import {
  collectionBlockers,
  id,
  retentionDefaults,
  savePrivacyDetails,
  savePrivacyRetention,
  type PrivacySettingsView,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import { MongoServerError, type ClientSession } from 'mongodb';
import type { z } from 'zod';
import { AccessModule, AccessService } from './access.js';
import { AuditModule, AuditService } from './audit.js';
import { AuthModule, AuthService } from './auth.js';
import { Database, type PrivacySettings } from './database.js';
import { ApiException, requestId, Validate } from './http.js';

const staleRefusal = () =>
  new ApiException(
    409,
    'stale_privacy',
    'These privacy settings changed since you opened them. Reload the page and try again.',
  );

/** Refuses an operator request without changing anything. */
export class ApprovalRefused extends Error {}

/**
 * A workspace's privacy settings: who controls the data, how to reach them, the privacy policy,
 * how long responses are kept, and whether Nithly has approved it to take real responses.
 */
@Injectable()
export class Privacy {
  constructor(
    private readonly db: Database,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  async get(orgId: string, userId: string): Promise<PrivacySettingsView> {
    await this.access.require(orgId, userId, 'privacy.read');
    return this.view(orgId);
  }

  async saveDetails(
    orgId: string,
    userId: string,
    input: z.infer<typeof savePrivacyDetails>,
    request: string,
  ) {
    const { revision, ...details } = input;
    await this.db.transaction(async (session) => {
      const previous = await this.lock(session, orgId, userId, revision);
      const changed = (['controllerName', 'privacyEmail', 'privacyPolicyUrl'] as const).filter(
        (key) => (previous?.[key] ?? null) !== details[key],
      );
      if (changed.length === 0) {
        return;
      }
      const { privacyPolicyUrl, ...required } = details;
      await this.write(
        session,
        { orgId, userId, previous },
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
    });
    return this.view(orgId);
  }

  async saveRetention(
    orgId: string,
    userId: string,
    input: z.infer<typeof savePrivacyRetention>,
    request: string,
  ) {
    const { revision, ...retention } = input;
    await this.db.transaction(async (session) => {
      const previous = await this.lock(session, orgId, userId, revision);
      // Confirming the defaults counts as a change: it is the first explicit choice.
      if (
        previous?.retention &&
        previous.retention.acceptedDays === retention.acceptedDays &&
        previous.retention.spamDays === retention.spamDays &&
        previous.retention.testDays === retention.testDays
      ) {
        return;
      }
      await this.write(session, { orgId, userId, previous }, { retention });
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'privacy.retention_changed',
        resource: { type: 'workspace', id: orgId },
        requestId: request,
        details: { ...retention },
      });
    });
    return this.view(orgId);
  }

  /**
   * Support's approval for a workspace to take real responses, or its withdrawal. Without
   * `apply` it only reports what would change.
   */
  async approve(input: {
    orgId: string;
    approve: boolean;
    reference: string;
    operator: string;
    apply: boolean;
  }) {
    const organization = await this.db.organizations.findOne({ _id: input.orgId });
    if (!organization) {
      throw new ApprovalRefused('No workspace has that ID.');
    }
    const approved = Boolean(organization.collectionApproval);
    const summary = {
      workspace: organization._id,
      approvedBefore: approved,
      approvedAfter: input.approve,
      changes: approved !== input.approve,
    };
    if (!input.apply || !summary.changes) {
      return summary;
    }
    await this.db.transaction(async (session) => {
      const update = input.approve
        ? {
            $set: {
              collectionApproval: {
                approvedAt: new Date(),
                operator: input.operator,
                reference: input.reference,
              },
            },
            $inc: { intakeSequence: 1 },
          }
        : { $unset: { collectionApproval: true as const }, $inc: { intakeSequence: 1 } };
      const result = await this.db.organizations.updateOne(
        { _id: input.orgId, collectionApproval: { $exists: approved } },
        update,
        { session },
      );
      if (result.modifiedCount !== 1) {
        throw new ApprovalRefused('Something changed meanwhile. No change was made.');
      }
      await this.audit.record(session, {
        scope: 'workspace',
        orgId: input.orgId,
        actorUserId: 'support',
        action: input.approve ? 'workspace.collection_approved' : 'workspace.collection_revoked',
        resource: { type: 'workspace', id: input.orgId },
        requestId: input.reference,
        details: { operator: input.operator },
      });
    });
    return summary;
  }

  /** Checks the permission and the revision the page saw, holding both until commit. */
  private async lock(session: ClientSession, orgId: string, userId: string, revision: number) {
    await this.access.require(orgId, userId, 'privacy.manage', { session, lock: true });
    const previous = await this.db.privacySettings.findOneAndUpdate(
      { orgId },
      { $inc: { lockSequence: 1 } },
      { session, returnDocument: 'after' },
    );
    if ((previous?.revision ?? 0) !== revision) {
      throw staleRefusal();
    }
    return previous;
  }

  private async write(
    session: ClientSession,
    {
      orgId,
      userId,
      previous,
    }: { orgId: string; userId: string; previous: PrivacySettings | null },
    changes: Partial<PrivacySettings>,
    cleared: readonly 'privacyPolicyUrl'[] = [],
  ) {
    const now = new Date();
    if (!previous) {
      // Two first saves at once meet on the unique orgId index: the later one is stale.
      try {
        await this.db.privacySettings.insertOne(
          { _id: randomUUID(), orgId, revision: 1, updatedBy: userId, updatedAt: now, ...changes },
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
    await this.db.privacySettings.updateOne(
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

  private async view(orgId: string): Promise<PrivacySettingsView> {
    const [settings, organization] = await Promise.all([
      this.db.privacySettings.findOne({ orgId }),
      this.db.organizations.findOne({ _id: orgId }, { projection: { collectionApproval: 1 } }),
    ]);
    const editor = settings
      ? await this.db.users.findOne(
          { _id: settings.updatedBy },
          { projection: { email: 1, firstName: 1, lastName: 1 } },
        )
      : null;
    const blockers = collectionBlockers(settings, Boolean(organization?.collectionApproval));
    const name = [editor?.firstName, editor?.lastName].filter(Boolean).join(' ').trim();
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
      approval: organization?.collectionApproval
        ? { approvedAt: organization.collectionApproval.approvedAt.toISOString() }
        : null,
      readiness: { ready: blockers.length === 0, blockers },
      updatedAt: settings?.updatedAt.toISOString() ?? null,
      updatedBy: editor ? { id: editor._id, name: name || null, email: editor.email } : null,
    };
  }
}

@Controller('organizations/:orgId/privacy')
class PrivacyController {
  constructor(
    private readonly privacy: Privacy,
    private readonly auth: AuthService,
  ) {}

  @Get()
  async get(@Req() request: Request, @Param('orgId', new Validate(id)) orgId: string) {
    const { user } = await this.auth.requireSession(request);
    return this.privacy.get(orgId, user._id);
  }

  @Put('details')
  async saveDetails(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(savePrivacyDetails)) body: z.infer<typeof savePrivacyDetails>,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.privacy.saveDetails(orgId, user._id, body, requestId(response));
  }

  @Put('retention')
  async saveRetention(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(savePrivacyRetention)) body: z.infer<typeof savePrivacyRetention>,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.privacy.saveRetention(orgId, user._id, body, requestId(response));
  }
}

@Module({
  imports: [AccessModule, AuditModule, AuthModule],
  controllers: [PrivacyController],
  providers: [Privacy],
  exports: [Privacy],
})
export class PrivacyModule {}
