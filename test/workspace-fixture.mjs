import { randomUUID } from 'node:crypto';

/** An acceptance of synthetic agreement versions, as an owner records one. */
export const acceptance = (by, at = new Date(), versions = { terms: 'test-1', dpa: 'test-1' }) => ({
  termsVersion: versions.terms,
  dpaVersion: versions.dpa,
  decision: 'accepted',
  at,
  by,
});

/** Privacy settings that satisfy collection eligibility, with synthetic details only. */
export const readyPrivacy = {
  controllerName: 'Synthetic Ltd',
  privacyEmail: 'privacy@example.test',
  privacyPolicyUrl: 'https://synthetic.example.test/privacy',
  retention: { acceptedDays: 365, spamDays: 30, testDays: 30 },
};

/**
 * The workspace record a fixture needs, eligible for real responses by default: privacy settings
 * complete (unless a test passes its own, or null for none) and the agreements accepted. `hold`
 * places a support hold.
 */
export const workspaceFixture = async (
  db,
  { orgId, ownerId, accepted = true, hold, privacy = readyPrivacy, now = new Date() },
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
  if (privacy || accepted) {
    const record = acceptance(ownerId, now);
    await db.privacySettings.insertOne({
      _id: randomUUID(),
      orgId,
      ...(privacy ?? {}),
      ...(accepted && { agreementsAccepted: record, agreementDecisions: [record] }),
      revision: 1,
      updatedBy: ownerId,
      updatedAt: now,
    });
  }
};
