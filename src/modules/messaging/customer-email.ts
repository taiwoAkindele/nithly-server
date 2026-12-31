import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { automationLimits, type EmailDelivery, type EmailSending } from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import { countEvent, currentCount } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { type Config, CONFIG } from '../../config/config.js';
import { Database } from '../../database/database.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { derivedId } from '../../platform/crypto/tokens.js';
import { type EmailCopy, Erasure } from '../../platform/erasure/erasure.js';
import { isProblem, wasAccepted } from './delivery-state.js';
import { Continuity } from '../../platform/safety/continuity.js';
import { EmailDays } from './email-days.js';
import type { LimitValues } from './email-limits.js';
import { EmailOutlet } from './email-outlet.js';
import { EmailPolicy, type Policy } from './email-policy.js';
import { dayMs, hourMs, minuteMs, platformOwner, sourceOwner } from './email-time.js';
import {
  type EmailMessage,
  type EmailRecipient,
  inForce,
  MessagingRepository,
} from './messaging.repository.js';
import { Recipients } from './recipients.js';
import { ReplyAddresses } from './reply-addresses.js';
import { StopLinks } from './stop-links.js';

export type SendRequest = {
  runId: string;
  actionId: string;
  /** What asks for it, such as a workflow. */
  sourceId: string;
  responseId: string;
  formId: string;
  occurredAt: Date;
  email: string;
  /** Where replies go: a reply address of this workspace. Null: nowhere. */
  replyToId: string | null;
};
/** What the business wrote. What every email also says is added here. */
export type SendContent = { subject: string; text: string; fromName: string; workspace: string };

export type ComposedEmail = {
  from: string;
  fromName: string;
  replyTo: string | null;
  subject: string;
  text: string;
  stopLink: string | null;
};

/** What may happen now. `proceed`: the message is recorded, and `send` may be called. */
export type Ruling =
  | {
      kind: 'proceed';
      value: {
        messageId: string;
        sourceId: string;
        formId: string;
        to: string;
        replyTo: string | null;
      };
    }
  | { kind: 'done' }
  | {
      kind: 'skipped' | 'cancelled' | 'failed' | 'unconfirmed';
      reason: string;
    }
  | { kind: 'wait'; reason: string; delayMs: number };
export type SendResult =
  Exclude<Ruling, { kind: 'proceed' }> | { kind: 'retry'; reason: string; delayMs?: number };

export const messageIdOf = (runId: string, actionId: string) =>
  derivedId('email-message', runId, actionId);

const wait = (reason: string, delayMs: number): Ruling => ({ kind: 'wait', reason, delayMs });
/** How long a provider that refuses the account is left alone before the next email tries it. */
const refusedMs = 5 * minuteMs;
/** Spreads what waits together over a while. Not a security value. */
/** Counted once an email has a place in its form's and its key's burst. */
const burstPlace = 'email-burst:place';
const spread = (ms: number) => Math.round(ms * (0.75 + Math.random() * 0.5));

/**
 * Email from a business to someone who responded to its form. Everything that decides whether one
 * may be sent, and what became of it, is here; what it is about belongs to whoever asks.
 */
@Injectable()
export class CustomerEmail implements OnModuleInit {
  constructor(
    private readonly repository: MessagingRepository,
    private readonly policy: EmailPolicy,
    private readonly continuity: Continuity,
    private readonly days: EmailDays,
    private readonly recipients: Recipients,
    private readonly replies: ReplyAddresses,
    private readonly links: StopLinks,
    private readonly outlet: EmailOutlet,
    private readonly limits: RateLimitsRepository,
    private readonly erasure: Erasure,
    private readonly db: Database,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    this.erasure.register({
      name: 'messaging',
      collections: ['email_messages'],
      eraseResponses: (session, scope, submissionIds) => this.erase(session, scope, submissionIds),
      copyResponses: (session, scope, submissionIds) => this.copies(session, scope, submissionIds),
    });
  }

  private async copies(session: ClientSession, scope: WorkspaceScope, responseIds: string[]) {
    const messages = await this.repository
      .messages(scope)
      .find({ responseId: { $in: responseIds } }, { session, sort: { createdAt: 1 }, limit: 5_000 })
      .toArray();
    const found = new Map<string, EmailCopy[]>();
    for (const { responseId, status, sentAt } of messages) {
      const copy = { type: 'confirmation', status, sentAt: sentAt?.toISOString() ?? null };
      found.set(responseId, [...(found.get(responseId) ?? []), copy]);
    }
    return found;
  }

  /** Forgets emails about erased responses. Later reports about them find nothing to update. */
  async erase(session: ClientSession, scope: WorkspaceScope, responseIds: readonly string[]) {
    await this.repository
      .messages(scope)
      .deleteMany({ responseId: { $in: [...responseIds] } }, { session });
  }

  /** Whether this workspace can send now, for its pages and for turning a workflow on. */
  async sending(scope: WorkspaceScope, session?: ClientSession): Promise<EmailSending> {
    const now = new Date();
    const policy = await this.policy.read(scope, session);
    const { state, reason } = this.policy.state(policy);
    const used = await this.days.on(scope.orgId, now, session);
    return {
      state,
      reason,
      sender: state === 'off' ? null : (this.config.customerEmail.sender?.email ?? null),
      today: { used: used.emails, limit: this.policy.workspaceDaily(policy, now) },
    };
  }

  /** How many tests may be sent. */
  async testLimits() {
    const limits = this.policy.limits(await this.policy.settings());
    return { person: limits['test-person-hourly'], workspace: limits['test-workspace-daily'] };
  }

  /** Whether one workflow's emails are stopped, with those of its form. */
  async sourceHeld(scope: WorkspaceScope, source: { sourceId: string; formId: string }) {
    return this.policy.sourceStopped(await this.policy.read(scope), source);
  }

  /**
   * Before anything is recorded: whether there is room at this moment. Counted outside the
   * transaction, so a repeated transaction doesn't count twice. An email that got its place in the
   * burst keeps it while it waits for anything else, such as its turn in a second.
   */
  async room(
    scope: WorkspaceScope,
    { runId, actionId, formId }: Pick<SendRequest, 'runId' | 'actionId' | 'formId'>,
    apiKeyId: string | null,
  ): Promise<Ruling | null> {
    const limits = this.policy.limits(await this.policy.settings());
    const everyMs = limits['burst-minutes'] * minuteMs;
    const messageId = messageIdOf(runId, actionId);
    const begun = await this.repository
      .messages(scope)
      .findOne({ _id: messageId }, { projection: { _id: 1 } });
    if (!begun && !(await currentCount(this.limits, burstPlace, messageId, everyMs))) {
      for (const [kind, key] of [
        ['form', formId],
        ['key', apiKeyId],
      ] as const) {
        const count = key && (await countEvent(this.limits, `email-burst:${kind}`, key, everyMs));
        if (count && count > limits['burst-count']) {
          return wait('email_burst', spread(everyMs));
        }
      }
      await countEvent(this.limits, burstPlace, messageId, everyMs);
    }
    const perSecond = limits['per-second'];
    const now = await countEvent(this.limits, 'email-pace', 'customer', 1_000);
    return now !== null && now <= perSecond
      ? null
      : wait('email_pace', spread(1_000 + (1_000 * (now ?? 0)) / perSecond));
  }

  /**
   * Decides whether an email may go, and records that it is about to, in the caller's
   * transaction. Every limit is counted in the same transaction, so many at once can't pass it.
   */
  async reserve(
    scope: WorkspaceScope,
    request: SendRequest,
    session: ClientSession,
    now = new Date(),
  ): Promise<Ruling> {
    const { email, occurredAt } = request;
    const messageId = messageIdOf(request.runId, request.actionId);
    const messages = this.repository.messages(scope);
    const message = await messages.findOne({ _id: messageId }, { session });
    if (message && message.status !== 'sending') {
      return this.known(message);
    }
    const policy = await this.policy.read(scope, session);
    const { settings } = policy;
    const limits = this.policy.limits(settings);
    const age = now.getTime() - occurredAt.getTime();
    const maybeSent = message?.handover !== undefined;

    const settle = async (ruling: Exclude<Ruling, { kind: 'proceed' | 'wait' | 'done' }>) => {
      const final = maybeSent ? ({ ...ruling, kind: 'unconfirmed' } as const) : ruling;
      if (message) {
        await messages.updateOne(
          { _id: messageId },
          {
            $set: {
              status: final.kind === 'unconfirmed' ? 'unconfirmed' : 'not_sent',
              reason: final.reason,
              updatedAt: now,
            },
          },
          { session },
        );
      }
      return final;
    };
    // From before a backup was restored: it may have been sent with nothing left to show it.
    if (settings.restoredAt && occurredAt <= settings.restoredAt) {
      return settle({ kind: 'unconfirmed', reason: 'database_restored' });
    }
    const timeLeft = limits[message ? 'finish-hours' : 'start-hours'] * hourMs - age;
    /** It can wait, but not past its time: then what it would wait for is why it isn't sent. */
    const orLate = (reason: string, delayMs: number) =>
      delayMs >= timeLeft ? settle({ kind: 'failed', reason }) : wait(reason, delayMs);

    const { state } = this.policy.state(policy);
    // Nobody has decided to send these. When someone does, it is for what comes in from then on.
    if (state === 'off' || state === 'not_enabled') {
      return settle({ kind: 'skipped', reason: `email_${state}` });
    }
    if (state !== 'ready') {
      return orLate(`email_${state}`, spread(10 * minuteMs));
    }
    if (this.policy.sourceStopped(policy, request)) {
      return orLate('email_workflow_held', spread(10 * minuteMs));
    }
    if (!(await this.continuity.allowsEmail(session))) {
      // Nobody can say yet that this isn't a restored backup. It is looked at again in a minute.
      return orLate('email_paused', spread(minuteMs));
    }
    if (settings.refused && now.getTime() - settings.refused.at.getTime() < refusedMs) {
      // The provider refuses the account. One email now and then finds out when it stops.
      return orLate('email_service', spread(refusedMs));
    }
    if (settings.quotaUntil && settings.quotaUntil > now) {
      return orLate(
        'email_capacity',
        settings.quotaUntil.getTime() - now.getTime() + spread(minuteMs),
      );
    }
    if (timeLeft <= 0) {
      return settle({ kind: 'failed', reason: 'too_late' });
    }

    // The address is read again each time. If it isn't the one this email began with, it stops:
    // a retry never goes to someone else.
    if (message && !this.recipients.same(message.recipient, email)) {
      return settle({ kind: 'cancelled', reason: 'recipient_changed' });
    }
    const ids = this.recipients.ids(email);
    const recipient = ids[0] ?? '';
    if (await this.links.stopped(scope, ids, session)) {
      return settle({ kind: 'skipped', reason: 'recipient_stopped' });
    }
    const suppressed = { _id: { $in: ids }, ...inForce };
    if (await this.repository.suppressions.findOne(suppressed, { session })) {
      return settle({ kind: 'skipped', reason: 'address_blocked' });
    }
    const replyTo = request.replyToId
      ? await this.replies.usable(scope, request.replyToId, session)
      : null;
    if (request.replyToId && !replyTo) {
      return settle({ kind: 'failed', reason: 'reply_address_unavailable' });
    }

    if (message) {
      await messages.updateOne(
        { _id: messageId },
        {
          $set: {
            handover: 'in_flight',
            updatedAt: now,
            // An attempt that never said how it ended: its process stopped.
            ...(message.handover && { unanswered: true as const }),
          },
          $inc: { attempts: 1 },
          $unset: { reason: true },
        },
        { session },
      );
      return {
        kind: 'proceed',
        value: {
          messageId,
          sourceId: request.sourceId,
          formId: request.formId,
          to: email,
          replyTo,
        },
      };
    }

    const recent = await this.recentOf(recipient, now, session);
    const tooMany = this.tooMany(recent, scope.orgId, request.formId, limits);
    if (tooMany) {
      return { kind: 'skipped', reason: tooMany };
    }
    if (!policy.workspace?.firstSentAt && (await this.policy.holdRelated(scope, now, session))) {
      return orLate('email_held', spread(10 * minuteMs));
    }
    const daily = this.policy.workspaceDaily(policy, now);
    if ((await this.days.on(scope.orgId, now, session)).emails >= daily) {
      return { kind: 'skipped', reason: 'workspace_limit' };
    }
    const full = await this.outlet.take('confirmations', limits, now, session);
    if (full) {
      return orLate('email_capacity', full.getTime() - now.getTime() + spread(5 * minuteMs));
    }
    await this.take(scope, policy, { recipient, recent, request }, now, session);
    await messages.insertOne(
      {
        _id: messageId,
        orgId: scope.orgId,
        responseId: request.responseId,
        formId: request.formId,
        origin: { runId: request.runId, actionId: request.actionId },
        sourceId: request.sourceId,
        recipient,
        status: 'sending',
        handover: 'in_flight',
        attempts: 1,
        occurredAt,
        createdAt: now,
        updatedAt: now,
        purgeAt: new Date(now.getTime() + automationLimits.historyDays * dayMs),
      },
      { session },
    );
    return {
      kind: 'proceed',
      value: { messageId, sourceId: request.sourceId, formId: request.formId, to: email, replyTo },
    };
  }

  private known({ status, reason }: EmailMessage): Ruling {
    return wasAccepted(status) && status !== 'failed'
      ? { kind: 'done' }
      : {
          kind: status === 'unconfirmed' ? 'unconfirmed' : 'failed',
          reason: reason ?? 'email_refused',
        };
  }

  /**
   * One address in one day. Anyone can type anyone's address into a form, so what limits these
   * emails is who gets them, not only who sends them.
   */
  private async recentOf(recipient: string, now: Date, session: ClientSession) {
    const known = await this.repository.recipients.findOne({ _id: recipient }, { session });
    return (known?.recent ?? []).filter(({ at }) => at.getTime() > now.getTime() - dayMs);
  }

  private tooMany(
    recent: EmailRecipient['recent'],
    orgId: string,
    formId: string,
    limits: LimitValues,
  ) {
    const mine = recent.filter((item) => item.orgId === orgId);
    if (mine.filter((item) => item.formId === formId).length >= limits['recipient-form']) {
      return 'recipient_recent';
    }
    return mine.length >= limits['recipient-workspace'] ||
      recent.length >= limits['recipient-everywhere']
      ? 'recipient_limit'
      : null;
  }

  private async take(
    scope: WorkspaceScope,
    policy: Policy,
    {
      recipient,
      recent,
      request: { formId, sourceId },
    }: { recipient: string; recent: EmailRecipient['recent']; request: SendRequest },
    now: Date,
    session: ClientSession,
  ) {
    const { orgId } = scope;
    await this.repository.recipients.updateOne(
      { _id: recipient },
      {
        $set: {
          recent: [...recent, { at: now, orgId, formId }],
          expiresAt: new Date(now.getTime() + dayMs),
        },
      },
      { upsert: true, session },
    );
    await this.days.add(orgId, 'emails', now, session);
    await this.days.add(sourceOwner(sourceId), 'emails', now, session);
    await this.days.add(platformOwner, 'emails', now, session);
    if (!policy.workspace?.firstSentAt) {
      await this.repository
        .workspaces(scope)
        .updateOne({ _id: orgId }, { $set: { firstSentAt: now } }, { upsert: true, session });
    }
  }

  /** The whole email. A preview and a test are made here too, so they are what is sent. */
  compose(
    scope: WorkspaceScope,
    { to, replyTo, content }: { to: string; replyTo: string | null; content: SendContent },
  ): ComposedEmail {
    const configured = this.policy.configured;
    const stopLink = configured ? this.links.url(scope.orgId, to) : null;
    return {
      from: `${content.fromName} <${this.config.customerEmail.sender?.email ?? 'not set up'}>`,
      fromName: content.fromName,
      replyTo,
      subject: content.subject,
      stopLink,
      text: [
        content.text,
        '',
        '--',
        `${content.workspace} sent this email because a confirmation was asked for when this address was entered in its form. If it wasn’t you, you can ignore it.`,
        ...(replyTo ? [] : ['Replies to this email aren’t read.']),
        ...(stopLink ? ['', `Stop these emails from ${content.workspace}: ${stopLink}`] : []),
      ].join('\n'),
    };
  }

  private mail(to: string, email: ComposedEmail) {
    return {
      to,
      subject: email.subject,
      text: email.text,
      fromName: email.fromName,
      ...(email.replyTo && { replyTo: email.replyTo }),
      headers: {
        ...(email.stopLink && {
          'List-Unsubscribe': `<${email.stopLink}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        }),
        // Nobody's out-of-office reply is wanted for an automatic email.
        'Auto-Submitted': 'auto-generated',
        'X-Auto-Response-Suppress': 'All',
      },
    };
  }

  /** A test, to the person writing it. It uses capacity, but isn't an email to a respondent. */
  async sendTest(
    scope: WorkspaceScope,
    to: string,
    email: ComposedEmail,
  ): Promise<'sent' | 'unavailable' | 'refused'> {
    const now = new Date();
    const policy = await this.policy.read(scope);
    if (this.policy.state(policy).state !== 'ready') {
      return 'unavailable';
    }
    const room = await this.db.transaction(async (session) => {
      if (
        !(await this.continuity.allowsEmail(session)) ||
        (await this.outlet.take('confirmations', this.policy.limits(policy.settings), now, session))
      ) {
        return false;
      }

      return true;
    });
    if (!room) {
      return 'unavailable';
    }
    const { kind } = await this.outlet.deliver({
      ...this.mail(to, { ...email, subject: `Test: ${email.subject}` }),
      idempotencyKey: randomUUID(),
    });
    return kind === 'accepted' ? 'sent' : 'refused';
  }

  /** Hands over an email that `reserve` let through, and records what came of it. */
  async send(
    scope: WorkspaceScope,
    { messageId, sourceId, formId, to, replyTo }: Extract<Ruling, { kind: 'proceed' }>['value'],
    content: SendContent,
  ): Promise<SendResult> {
    const handover = await this.outlet.deliver({
      ...this.mail(to, this.compose(scope, { to, replyTo, content })),
      idempotencyKey: messageId,
      tags: { message: messageId, workspace: scope.orgId, source: sourceId, form: formId },
    });
    const now = new Date();
    const messages = this.repository.messages(scope);
    switch (handover.kind) {
      case 'accepted':
        // A report can arrive before this answer: what it said stays. An erased email stays gone.
        await messages.updateOne(
          { _id: messageId, status: { $in: ['sending', 'unconfirmed'] } },
          {
            $set: { status: 'sent', updatedAt: now },
            $unset: { handover: true, reason: true },
          },
        );
        await messages.updateOne(
          { _id: messageId },
          {
            $set: {
              sentAt: now,
              ...(handover.providerId && { providerId: handover.providerId }),
            },
          },
        );
        return { kind: 'done' };
      case 'refused':
        await messages.updateOne(
          { _id: messageId, status: 'sending' },
          {
            $set: { status: 'failed', reason: handover.reason, problemAt: now, updatedAt: now },
            $unset: { handover: true },
          },
        );
        return { kind: 'failed', reason: handover.reason };
      case 'repeated':
        await messages.updateOne(
          { _id: messageId, status: 'sending' },
          { $set: { status: 'unconfirmed', reason: 'no_answer', updatedAt: now } },
        );
        return { kind: 'unconfirmed', reason: 'no_answer' };
      case 'later': {
        // This attempt certainly didn't send it. An earlier one without an answer still might have.
        const { reason, delayMs } = handover;
        await messages.updateOne(
          { _id: messageId, status: 'sending', unanswered: { $exists: false } },
          { $set: { updatedAt: now }, $unset: { handover: true } },
        );
        return { kind: 'wait', reason, delayMs: spread(delayMs) };
      }
      case 'unknown': {
        await messages.updateOne(
          { _id: messageId, status: 'sending' },
          { $set: { handover: 'uncertain', unanswered: true, updatedAt: now } },
        );
        return { kind: 'retry', reason: handover.reason, delayMs: spread(handover.delayMs) };
      }
    }
  }

  /**
   * Whoever asked is stopping. An email that may already be on its way can't be called back, and
   * it is said so; otherwise it won't be sent.
   */
  async interrupt(
    scope: WorkspaceScope,
    { runId, actionId, reason }: { runId: string; actionId: string; reason: string },
    session: ClientSession,
  ): Promise<Exclude<Ruling, { kind: 'proceed' | 'wait' }>> {
    const messages = this.repository.messages(scope);
    const _id = messageIdOf(runId, actionId);
    const message = await messages.findOne({ _id }, { session });
    if (!message) {
      return { kind: 'cancelled', reason };
    }
    if (message.status !== 'sending') {
      const known = this.known(message);
      return known.kind === 'proceed' || known.kind === 'wait'
        ? { kind: 'cancelled', reason }
        : known;
    }
    const unconfirmed = message.handover !== undefined;
    await messages.updateOne(
      { _id },
      {
        $set: {
          status: unconfirmed ? 'unconfirmed' : 'not_sent',
          reason,
          updatedAt: new Date(),
        },
      },
      { session },
    );
    return { kind: unconfirmed ? 'unconfirmed' : 'cancelled', reason };
  }

  /** What is known of the emails of these runs, for their history. */
  async deliveries(scope: WorkspaceScope, messageIds: readonly string[]) {
    const messages =
      messageIds.length === 0
        ? []
        : await this.repository
            .messages(scope)
            .find({ _id: { $in: [...messageIds] } }, { limit: messageIds.length })
            .toArray();
    const found = new Map(
      messages.map(({ _id, status, sentAt, deliveredAt, problemAt }): [string, EmailDelivery] => [
        _id,
        {
          status,
          sentAt: sentAt?.toISOString() ?? null,
          deliveredAt: deliveredAt?.toISOString() ?? null,
          problemAt: isProblem(status) ? (problemAt?.toISOString() ?? null) : null,
        },
      ]),
    );
    return (messageId: string) => found.get(messageId) ?? null;
  }
}
