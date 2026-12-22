import { randomUUID } from 'node:crypto';

/** Privacy settings that satisfy the production gate, with synthetic details only. */
export const readyPrivacy = {
  controllerName: 'Synthetic Ltd',
  privacyEmail: 'privacy@example.test',
  privacyPolicyUrl: 'https://synthetic.example.test/privacy',
  retention: { acceptedDays: 365, spamDays: 30, testDays: 30 },
};

/**
 * The workspace record a fixture needs, approved for real responses by default, with privacy
 * settings that satisfy the gate unless a test passes its own (or null for none).
 */
export const workspaceFixture = async (
  db,
  { orgId, ownerId, approved = true, privacy = readyPrivacy, now = new Date() },
) => {
  await db.organizations.insertOne({
    _id: orgId,
    name: 'Synthetic workspace',
    createdBy: ownerId,
    operationId: randomUUID(),
    createdAt: now,
    ...(approved && {
      collectionApproval: { approvedAt: now, operator: 'synthetic', reference: 'synthetic' },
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
