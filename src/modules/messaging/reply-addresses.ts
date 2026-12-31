import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  automationLimits,
  type ReplyAddress as ReplyAddressView,
  type ReplyAddressRequest,
} from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import { ApiException } from '../../common/http.js';
import { rateLimit } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { type Config, CONFIG } from '../../config/config.js';
import { UsersRepository } from '../../core/users.repository.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database } from '../../database/database.js';
import { crossTenant, systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { token, tokenHash } from '../../platform/crypto/tokens.js';
import { Continuity } from '../../platform/safety/continuity.js';
import { oneLine } from './email-content.js';

import { EmailOutlet } from './email-outlet.js';
import { EmailPolicy } from './email-policy.js';
import { dayMs } from './email-time.js';
import { inForce, MessagingRepository, type ReplyAddress } from './messaging.repository.js';
import { Recipients } from './recipients.js';

const answerWithinMs = 3 * dayMs;
/** Checks are emails to people who didn't ask for one, so they have limits of their own. */
const checks = { workspace: 5, address: 3, everyMs: dayMs } as const;

const missing = () => new ApiException(404, 'not_found', 'Reply address not found.');
const badLink = () =>
  new ApiException(404, 'not_found', 'This link has expired or was already used.');

type Actor = { userId: string; requestId: string };

/** Addresses that answers to a workspace's emails go to, each confirmed by whoever reads it. */
@Injectable()
export class ReplyAddresses {
  constructor(
    private readonly repository: MessagingRepository,
    private readonly users: UsersRepository,
    private readonly workspaces: WorkspacesRepository,
    private readonly policy: EmailPolicy,
    private readonly outlet: EmailOutlet,
    private readonly continuity: Continuity,
    private readonly recipients: Recipients,
    private readonly limits: RateLimitsRepository,
    private readonly audit: AuditService,
    private readonly db: Database,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** A member's own address counts only while they are a member and it is still theirs. */
  private async current(scope: WorkspaceScope, address: ReplyAddress, session?: ClientSession) {
    if (address.status !== 'verified') {
      return false;
    }
    if (!address.accountUserId) {
      return true;
    }
    const option = session ? { session } : {};
    const [membership, user] = [
      await this.workspaces.findMembership(scope.orgId, address.accountUserId, session),
      await this.users.users.findOne(
        { _id: address.accountUserId },
        { ...option, projection: { email: 1, emailVerifiedAt: 1 } },
      ),
    ];
    return Boolean(
      membership && user?.emailVerifiedAt && user.email.toLowerCase() === address.email,
    );
  }

  /** The address, if replies may go to it at this moment. */
  async usable(scope: WorkspaceScope, id: string, session?: ClientSession) {
    const address = await this.repository
      .replyAddresses(scope)
      .findOne({ _id: id }, session ? { session } : {});
    return address && (await this.current(scope, address, session)) ? address.email : null;
  }

  async list(scope: WorkspaceScope, inUse: (id: string) => boolean): Promise<ReplyAddressView[]> {
    const now = new Date();
    const addresses = await this.repository
      .replyAddresses(scope)
      .find({}, { sort: { createdAt: 1 }, limit: automationLimits.replyAddresses })
      .toArray();
    return Promise.all(
      addresses.map(async (address) => ({
        id: address._id,
        email: address.email,
        status:
          address.status === 'verified'
            ? (await this.current(scope, address))
              ? ('verified' as const)
              : ('unavailable' as const)
            : address.expiresAt && address.expiresAt < now
              ? ('expired' as const)
              : ('pending' as const),
        account: address.accountUserId !== undefined,
        inUse: inUse(address._id),
        createdAt: address.createdAt.toISOString(),
        verifiedAt: address.verifiedAt?.toISOString() ?? null,
      })),
    );
  }

  private record(
    session: ClientSession,
    orgId: string,
    { userId, requestId }: Actor,
    action:
      | 'email.reply_address_added'
      | 'email.reply_address_verified'
      | 'email.reply_address_declined'
      | 'email.reply_address_removed',
    id: string,
  ) {
    return this.audit.record(session, {
      scope: 'workspace',
      orgId,
      actorUserId: userId,
      action,
      resource: { type: 'reply_address', id },
      requestId,
    });
  }

  /** Adds an address. A member's own needs no email: signing up already proved it. */
  async add(
    authorize: (session: ClientSession) => Promise<WorkspaceScope>,
    actor: Actor,
    email: string,
  ): Promise<{ id: string }> {
    const user = await this.users.users.findOne({ _id: actor.userId });
    const own = Boolean(user?.emailVerifiedAt) && user?.email.toLowerCase() === email;
    const proof = own ? undefined : token();
    const now = new Date();
    const added = await this.db.transaction(async (session) => {
      const scope = await authorize(session);
      const addresses = this.repository.replyAddresses(scope);
      const existing = await addresses.find({}, { session }).toArray();
      const same = existing.find((address) => address.email === email);
      if (same?.status === 'verified' && (await this.current(scope, same, session))) {
        return { scope, id: same._id, send: false };
      }
      if (!same && existing.length >= automationLimits.replyAddresses) {
        throw new ApiException(
          422,
          'validation_failed',
          `A workspace can have ${automationLimits.replyAddresses} reply addresses. Remove one first.`,
          { email: `A workspace can have ${automationLimits.replyAddresses} reply addresses.` },
        );
      }
      if (proof) {
        await this.requireSending(scope, session);
      }
      const id = same?._id ?? randomUUID();
      const state = proof
        ? {
            status: 'pending' as const,
            proof: tokenHash(proof),
            expiresAt: new Date(now.getTime() + answerWithinMs),
          }
        : { status: 'verified' as const, accountUserId: actor.userId, verifiedAt: now };
      const document = { email, createdBy: actor.userId, createdAt: now, ...state };
      if (same) {
        // One that lapsed starts again: whoever read it before has to confirm it again.
        await addresses.replaceOne({ _id: id }, { orgId: scope.orgId, ...document }, { session });
      } else {
        await addresses.insertOne({ _id: id, orgId: scope.orgId, ...document }, { session });
      }
      await this.record(session, scope.orgId, actor, 'email.reply_address_added', id);
      return { scope, id, send: true };
    });
    if (proof && added.send) {
      await this.ask(added.scope, email, proof);
    }
    return { id: added.id };
  }

  private async requireSending(scope: WorkspaceScope, session: ClientSession) {
    const { state } = this.policy.state(await this.policy.read(scope, session));
    if (state !== 'ready') {
      throw new ApiException(
        409,
        'email_unavailable',
        'Nithly can’t send the email that confirms this address right now. You can use your own account address.',
      );
    }
  }

  private async ask(scope: WorkspaceScope, email: string, proof: string) {
    await rateLimit(
      this.limits,
      'reply-check:workspace',
      scope.orgId,
      checks.workspace,
      checks.everyMs,
    );
    await rateLimit(
      this.limits,
      'reply-check:address',
      this.recipients.id(email),
      checks.address,
      checks.everyMs,
    );
    const unavailable = () =>
      new ApiException(
        503,
        'email_unavailable',
        'The email that confirms this address couldn’t be sent. Add it again in a few minutes.',
      );
    const suppressed = { _id: { $in: this.recipients.ids(email) }, ...inForce };
    if (await this.repository.suppressions.findOne(suppressed)) {
      throw new ApiException(
        422,
        'validation_failed',
        'Email to this address comes back. Check it, or use another one.',
        { email: 'Email to this address comes back.' },
      );
    }
    const now = new Date();
    const policy = await this.policy.read(scope);
    // What stops this workspace's emails, or everyone's, stops this one too.
    if (['off', 'held', 'paused'].includes(this.policy.state(policy).state)) {
      throw unavailable();
    }
    const limits = this.policy.limits(policy.settings);
    const room = await this.db.transaction(
      async (session) =>
        (await this.continuity.allowsEmail(session)) &&
        !(await this.outlet.take('security', limits, now, session)),
    );
    if (!room) {
      throw unavailable();
    }
    const workspace = await this.workspaces
      .organizations(scope)
      .findOne({}, { projection: { name: 1 } });
    const link = new URL(`/reply-address#token=${proof}`, this.config.surfaces.app).href;
    const handover = await this.outlet.deliver({
      to: email,
      subject: 'Confirm where replies should go',
      text: `${oneLine(workspace?.name ?? 'A business')} wants replies to the emails it sends with Nithly to come to this address.\n\nOpen this link to confirm or refuse:\n${link}\n\nThe link expires in 3 days. If you don’t know this business, you can ignore this email: nothing is sent to you unless you confirm.`,
      idempotencyKey: tokenHash(proof),
      fromName: 'Nithly',
    });
    if (handover.kind !== 'accepted' && handover.kind !== 'unknown') {
      throw unavailable();
    }
  }

  private async open(proof: string, session?: ClientSession) {
    const found = await this.repository
      .replyAddresses(crossTenant('reply_address_link'))
      .findOne(
        { proof: tokenHash(proof), status: 'pending', expiresAt: { $gt: new Date() } },
        session ? { session } : {},
      );
    if (!found) {
      throw badLink();
    }
    return found;
  }

  /** What a link asks, for the page it opens. The proof stays valid until it is answered. */
  async request(proof: string): Promise<ReplyAddressRequest> {
    const found = await this.open(proof);
    const workspace = await this.workspaces
      .organizations(systemScope(found.orgId, 'email_link'))
      .findOne({}, { projection: { name: 1 } });
    return {
      workspace: workspace?.name ?? '',
      email: found.email,
      expiresAt: (found.expiresAt ?? new Date()).toISOString(),
    };
  }

  /** Whoever reads the address agrees, or refuses, which removes it. */
  async answer(proof: string, answer: 'confirm' | 'decline', requestId: string) {
    await this.db.transaction(async (session) => {
      const { _id, orgId } = await this.open(proof, session);
      const addresses = this.repository.replyAddresses(systemScope(orgId, 'email_link'));
      if (answer === 'confirm') {
        await addresses.updateOne(
          { _id },
          {
            $set: { status: 'verified', verifiedAt: new Date() },
            $unset: { proof: true, expiresAt: true },
          },
          { session },
        );
      } else {
        await addresses.deleteOne({ _id }, { session });
      }
      await this.record(
        session,
        orgId,
        // Whoever read the email, who needn't have an account.
        { userId: 'address-owner', requestId },
        answer === 'confirm' ? 'email.reply_address_verified' : 'email.reply_address_declined',
        _id,
      );
    });
  }

  async remove(scope: WorkspaceScope, actor: Actor, id: string, session: ClientSession) {
    const { deletedCount } = await this.repository
      .replyAddresses(scope)
      .deleteOne({ _id: id }, { session });
    if (deletedCount === 0) {
      throw missing();
    }
    await this.record(session, scope.orgId, actor, 'email.reply_address_removed', id);
  }
}
