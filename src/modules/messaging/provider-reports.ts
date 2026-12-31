import { Inject, Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { z } from 'zod';
import { type Config, CONFIG } from '../../config/config.js';
import { Database } from '../../database/database.js';
import { systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { Events } from '../../platform/jobs/events.js';
import { Continuity } from '../../platform/safety/continuity.js';
import { isProblem, type Report, replaces, wasAccepted } from './delivery-state.js';
import { EmailDays } from './email-days.js';
import { EmailPolicy } from './email-policy.js';
import { dayMs, minuteMs, platformOwner, sourceOwner } from './email-time.js';
import { type EmailSuppression, MessagingRepository, settingsId } from './messaging.repository.js';
import { Recipients } from './recipients.js';
import { StopLinks } from './stop-links.js';
import { signedBy, type SignedHeaders } from './webhook-signature.js';

/** An email given up as unconfirmed turned out to have been accepted. */
export const emailConfirmed = 'email.confirmed';

const reports: Record<string, Report> = {
  'email.sent': 'sent',
  'email.delivered': 'delivered',
  'email.delivery_delayed': 'delayed',
  'email.bounced': 'bounced',
  'email.complained': 'complained',
  'email.suppressed': 'blocked',
  'email.failed': 'failed',
};
/** Longer than the provider keeps trying to deliver one report. */
const rememberedMs = 45 * dayMs;
/** The provider keeps its own list, and says so again if it still refuses the address. */
const suppressedMs = 365 * dayMs;
/** One that was lifted is kept a little longer, for the ledger. */
const liftedMs = 90 * dayMs;

/** Anyone can post here, so a refusal is worth one line now and then, not one each. */
const refusalEveryMs = 10 * minuteMs;

const uuid = z.uuid();
/** Only what is used. Everything else a report carries is dropped unread. */
const payload = z.object({
  type: z.string().max(100),
  created_at: z.string().max(60).optional(),
  data: z.object({
    created_at: z.string().max(60).optional(),
    to: z.union([z.array(z.string().max(400)).max(50), z.string().max(400)]).optional(),
    email: z.string().max(400).optional(),
    tags: z.record(z.string(), z.string().max(300)).optional().catch(undefined),
    bounce: z
      .object({ type: z.string().max(60).optional() })
      .optional()
      .catch(undefined),
  }),
});
type Payload = z.infer<typeof payload>;

const timeOf = (value: string | undefined, now: Date) => {
  const at = value ? new Date(value) : now;
  // A time that can't be read, or hasn't come yet, is taken as now.
  return Number.isNaN(at.getTime()) || at > now ? now : at;
};

/**
 * What the provider reports about emails, whichever way and however often it arrives. Reports
 * cover every email of the provider account, so other kinds of email, and other deployments that
 * share it, come through here too: only what names an email of ours is counted.
 */
@Injectable()
export class ProviderReports {
  private refusalLoggedAt = 0;

  constructor(
    private readonly repository: MessagingRepository,
    private readonly recipients: Recipients,
    private readonly links: StopLinks,
    private readonly days: EmailDays,
    private readonly policy: EmailPolicy,
    private readonly events: Events,
    private readonly continuity: Continuity,
    private readonly db: Database,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  get enabled() {
    const { webhookSecrets, secrets } = this.config.customerEmail;
    return webhookSecrets.length > 0 && secrets.length > 0;
  }

  /** `refused`: not signed by the provider. Anything signed is accepted, understood or not. */
  async receive(headers: SignedHeaders, body: Buffer): Promise<'accepted' | 'refused'> {
    if (!headers.id || !signedBy(this.config.customerEmail.webhookSecrets, headers, body)) {
      this.refused();
      return 'refused';
    }
    let content: unknown;
    try {
      content = JSON.parse(body.toString('utf8'));
    } catch {
      return 'accepted';
    }
    const read = payload.safeParse(content);
    if (read.success) {
      try {
        await this.apply(headers.id, read.data);
      } catch (error) {
        // The provider sends it again, for days if it has to.
        this.policy.alert('report_failed', 'error');
        throw error;
      }
    }
    await this.repository.settings.updateOne(
      { _id: settingsId, unreportedSince: { $exists: true } },
      { $unset: { unreportedSince: true } },
    );
    return 'accepted';
  }

  private refused(now = Date.now()) {
    if (now - this.refusalLoggedAt >= refusalEveryMs) {
      this.refusalLoggedAt = now;
      this.policy.alert('report_refused', 'signature');
    }
  }

  private async apply(eventId: string, event: Payload) {
    const now = new Date();
    // One account can serve several deployments, and each only knows its own people. An email
    // without the tag is from before there was one, or from the provider's own list.
    const deployment = event.data.tags?.['deployment'];
    if (deployment && deployment !== this.continuity.deployment) {
      return;
    }
    await this.db.transaction(async (session) => {
      const seen = await this.repository.events.findOne({ _id: eventId }, { session });
      if (seen) {
        return;
      }
      await this.repository.events.insertOne(
        { _id: eventId, expiresAt: new Date(now.getTime() + rememberedMs) },
        { session },
      );
      const report = reports[event.type];
      const at = timeOf(event.created_at ?? event.data.created_at, now);
      if (event.type.startsWith('suppression.')) {
        await this.providerList(event, at, session);
        return;
      }
      // A temporary bounce is tried again by the provider: a delay, not an end.
      const temporary =
        report === 'bounced' && event.data.bounce?.type?.toLowerCase() === 'temporary';
      if (report) {
        await this.about(temporary ? 'delayed' : report, event, { at, now }, session);
      }
    });
  }

  private addresses({ data: { to, email } }: Payload) {
    const list = [...(Array.isArray(to) ? to : to ? [to] : []), ...(email ? [email] : [])];
    return list.map((entry) => /<([^<>]+)>\s*$/.exec(entry)?.[1] ?? entry);
  }

  private async suppress(
    event: Payload,
    reason: EmailSuppression['reason'],
    at: Date,
    session: ClientSession,
  ) {
    for (const email of this.addresses(event)) {
      const _id = this.recipients.id(email);
      const known = await this.repository.suppressions.findOne({ _id }, { session });
      if (known?.reason === 'blocked' && !known.lifted) {
        continue;
      }
      await this.repository.suppressions.replaceOne(
        { _id },
        { reason, at, changedAt: new Date(), purgeAt: new Date(at.getTime() + suppressedMs) },
        { upsert: true, session },
      );
    }
  }

  /** The provider's own list changed, there or because of another email. */
  private async providerList(event: Payload, at: Date, session: ClientSession) {
    if (event.type === 'suppression.added') {
      await this.suppress(event, 'provider', at, session);
    } else if (event.type === 'suppression.removed') {
      for (const email of this.addresses(event)) {
        const now = new Date();
        await this.repository.suppressions.updateMany(
          {
            _id: { $in: this.recipients.ids(email) },
            reason: { $ne: 'blocked' },
            // Added again since: this report is the older one.
            at: { $lte: at },
          },
          {
            $set: {
              lifted: true,
              changedAt: now,
              purgeAt: new Date(now.getTime() + liftedMs),
            },
          },
          { session },
        );
      }
    }
  }

  private async about(
    report: Report,
    event: Payload,
    { at, now }: { at: Date; now: Date },
    session: ClientSession,
  ) {
    if (report === 'bounced' || report === 'complained' || report === 'blocked') {
      await this.suppress(event, report === 'blocked' ? 'provider' : report, at, session);
    }
    const orgId = uuid.safeParse(event.data.tags?.['workspace']).data;
    const messageId = uuid.safeParse(event.data.tags?.['message']).data;
    // The email may be erased by now: which workflow sent it is still told by its tag.
    const sourceId = uuid.safeParse(event.data.tags?.['source']).data;
    const formId = uuid.safeParse(event.data.tags?.['form']).data;
    if (!orgId || !messageId) {
      return;
    }
    const scope = systemScope(orgId, 'email_report');
    // Only a workspace that has sent from this deployment. Its email may be erased by now: what
    // came of it still counts against the workspace, and nothing about the person comes back.
    const sender = await this.repository.workspaces(scope).findOne({}, { session });
    if (!sender?.firstSentAt) {
      return;
    }
    if (report === 'complained') {
      for (const email of this.addresses(event)) {
        await this.links.add(scope, this.recipients.id(email), 'complaint', session);
      }
    }
    await this.update(scope, messageId, report, at, session);
    if (report === 'delivered' || report === 'bounced' || report === 'complained') {
      await this.days.add(orgId, report, now, session);
      await this.days.add(platformOwner, report, now, session);
      if (sourceId) {
        await this.days.add(sourceOwner(sourceId), report, now, session);
      }
      if (report !== 'delivered') {
        await this.policy.protect(scope, { sourceId, formId }, now, session);
      }
    }
  }

  private async update(
    scope: WorkspaceScope,
    messageId: string,
    report: Report,
    at: Date,
    session: ClientSession,
  ) {
    const messages = this.repository.messages(scope);
    const message = await messages.findOne({ _id: messageId }, { session });
    if (!message || !replaces(report, message.status)) {
      return;
    }
    await messages.updateOne(
      { _id: messageId },
      {
        $set: {
          status: report,
          updatedAt: new Date(),
          ...(report === 'delivered' && { deliveredAt: at }),
          ...(isProblem(report) && { problemAt: at }),
          ...(!message.sentAt && { sentAt: at }),
        },
        $unset: { handover: true, reason: true },
      },
      { session },
    );
    if (wasAccepted(report) && ['sending', 'unconfirmed'].includes(message.status)) {
      await this.events.publish(session, scope, {
        type: emailConfirmed,
        subjectId: messageId,
        payload: { ...message.origin },
      });
    }
  }
}
