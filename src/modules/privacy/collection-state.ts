import type { CollectionState } from '@nithly/contracts';
import type { Organization } from '../../core/workspaces.repository.js';

/**
 * A workspace's standing for the shared eligibility rule (`collectionBlockers`), read from its
 * stored documents. Intake, the hosted page, the form detail and the Privacy page all use this.
 * Legal agreements are completed at business onboarding, outside Nithly, so they don't count.
 */
export const collectionStateOf = (
  organization: Pick<Organization, 'collectionHold'> | null | undefined,
): CollectionState => ({
  hold: organization?.collectionHold?.status ?? null,
});
