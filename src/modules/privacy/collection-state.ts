import type { CollectionState } from '@nithly/contracts';
import type { Config } from '../../config/config.js';
import type { Organization } from '../../core/workspaces.repository.js';
import type { PrivacySettings } from './privacy.repository.js';

/**
 * A workspace's standing for the shared eligibility rule (`collectionBlockers`), read from its
 * stored documents. Intake, the hosted page, the form detail and the Privacy page all use this.
 */
export const collectionStateOf = (
  organization: Pick<Organization, 'collectionHold'> | null | undefined,
  privacy: Pick<PrivacySettings, 'agreementsAccepted'> | null | undefined,
  config: Pick<Config, 'agreements'>,
): CollectionState => ({
  hold: organization?.collectionHold?.status ?? null,
  agreementsAccepted: Boolean(privacy?.agreementsAccepted),
  agreementsPublished: config.agreements !== null,
});
