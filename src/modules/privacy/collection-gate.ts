import { Inject, Injectable } from '@nestjs/common';
import { collectionBlockers } from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import { type Config, CONFIG } from '../../config/config.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { collectionStateOf } from './collection-state.js';
import { PrivacyRepository } from './privacy.repository.js';

const sessionOption = (session?: ClientSession) => (session ? { session } : {});

/**
 * Whether a workspace may collect real responses, and the privacy settings forms and intake
 * read. The one place outside the privacy module that the eligibility rule is applied from.
 */
@Injectable()
export class CollectionGate {
  constructor(
    private readonly privacyRepository: PrivacyRepository,
    private readonly workspacesRepository: WorkspacesRepository,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** The workspace's privacy settings (policy link, retention), or null. */
  settings(scope: WorkspaceScope, session?: ClientSession) {
    return this.privacyRepository.privacySettings(scope).findOne({}, sessionOption(session));
  }

  /**
   * What stops the workspace collecting real responses: a support hold, the agreements,
   * unconfirmed retention. Empty when it may collect. With the settings and the workspace's name,
   * which hosted pages show beside the policy link.
   */
  async eligibility(scope: WorkspaceScope, session?: ClientSession) {
    const [privacy, organization] = await Promise.all([
      this.settings(scope, session),
      this.workspacesRepository
        .organizations(scope)
        .findOne({}, { ...sessionOption(session), projection: { collectionHold: 1, name: 1 } }),
    ]);
    const blockers = collectionBlockers(
      privacy,
      collectionStateOf(organization, privacy, this.config),
    );
    return { blockers, privacy, workspaceName: organization?.name ?? null };
  }

  /**
   * Intake's check, inside its transaction. Both documents are written, so a hold placed or a
   * setting changed at the same moment conflicts with the submission. True when it may.
   */
  async admitIntake(scope: WorkspaceScope, session: ClientSession) {
    const organization = await this.workspacesRepository
      .organizations(scope)
      .findOneAndUpdate({}, { $inc: { intakeSequence: 1 } }, { session, returnDocument: 'after' });
    const privacy = await this.privacyRepository
      .privacySettings(scope)
      .findOneAndUpdate({}, { $inc: { intakeSequence: 1 } }, { session, returnDocument: 'after' });
    const state = collectionStateOf(organization, privacy, this.config);
    return collectionBlockers(privacy, state).length === 0;
  }
}
