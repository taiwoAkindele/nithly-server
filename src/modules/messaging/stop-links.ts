import { Inject, Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { type Config, CONFIG } from '../../config/config.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { type EmailStop, MessagingRepository } from './messaging.repository.js';
import { Recipients } from './recipients.js';

export const stopPath = '/f/stop-emails';
const stopId = (orgId: string, recipient: string) => `${orgId}:${recipient}`;

/**
 * Asking one business to stop these emails. It is about that business only, and about these
 * emails only: marketing has its own opt-out, and other businesses on Nithly aren't affected.
 */
@Injectable()
export class StopLinks {
  constructor(
    private readonly repository: MessagingRepository,
    private readonly recipients: Recipients,
    private readonly workspaces: WorkspacesRepository,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  url(orgId: string, email: string) {
    const token = this.recipients.stopToken(orgId, email);
    return new URL(`${stopPath}/${token}`, this.config.surfaces.public).href;
  }

  async stopped(scope: WorkspaceScope, recipientIds: readonly string[], session: ClientSession) {
    return Boolean(
      await this.repository
        .stops(scope)
        .findOne(
          { _id: { $in: recipientIds.map((id) => stopId(scope.orgId, id)) } },
          { session, projection: { _id: 1 } },
        ),
    );
  }

  private read(token: string) {
    return this.config.customerEmail.secrets.length > 0
      ? this.recipients.readStopToken(token)
      : null;
  }

  /** The business a link is about, by name, or null for a link that isn't valid. */
  async about(token: string) {
    const found = this.read(token);
    const workspace =
      found &&
      (await this.workspaces
        .organizations(systemScope(found.orgId, 'email_link'))
        .findOne({}, { projection: { name: 1 } }));
    return workspace && { name: workspace.name };
  }

  /** Stops them. Asked again, it changes nothing. */
  async stop(token: string) {
    const about = await this.about(token);
    const found = about && this.read(token);
    if (found) {
      await this.add(systemScope(found.orgId, 'email_link'), found.recipient, 'link');
    }
    return about;
  }

  async add(
    scope: WorkspaceScope,
    recipient: string,
    source: EmailStop['source'],
    session?: ClientSession,
  ) {
    await this.repository
      .stops(scope)
      .updateOne(
        { _id: stopId(scope.orgId, recipient) },
        { $setOnInsert: { at: new Date(), source } },
        { upsert: true, ...(session && { session }) },
      );
  }
}
