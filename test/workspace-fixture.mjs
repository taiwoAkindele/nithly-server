import { randomUUID } from 'node:crypto';

/** Privacy settings that satisfy collection eligibility, with synthetic details only. */
export const readyPrivacy = {
  privacyPolicyUrl: 'https://synthetic.example.test/privacy',
  retention: { acceptedDays: 365, spamDays: 30, testDays: 30 },
};

/**
 * The workspace record a fixture needs, eligible for real responses by default: privacy settings
 * complete (unless a test passes its own, or null for none). `hold` places a support hold. Legal
 * agreements are completed at business onboarding, outside Nithly, so nothing here records them.
 */
export const workspaceFixture = async (
  db,
  { orgId, ownerId, hold, privacy = readyPrivacy, now = new Date() },
) => {
  await db.organizations.insertOne({
    _id: orgId,
    name: 'Synthetic workspace',
    createdBy: ownerId,
    operationId: randomUUID(),
    createdAt: now,
    ...(hold && {
      collectionHold: {
        status: hold,
        reason: 'support_flag',
        at: now,
        operator: 'synthetic',
        reference: 'synthetic',
      },
    }),
  });
  if (privacy) {
    await db.privacySettings.insertOne({
      _id: randomUUID(),
      orgId,
      ...privacy,
      revision: 1,
      updatedBy: ownerId,
      updatedAt: now,
    });
  }
};
