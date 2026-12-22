// Seeds the end-to-end test database with synthetic people and a workspace ready for real
// responses. It runs only inside the api-e2e container, against its own in-memory database, and
// refuses anything else, so it can never touch development or production data.
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { hashPassword, passwordIdentity } from '../dist/modules/auth/password-credentials.js';

const uri = process.env.MONGODB_URI ?? '';
if (
  process.env.NODE_ENV !== 'test' ||
  process.env.MONGODB_DATABASE !== 'nithly_marketing_test' ||
  !uri.startsWith('mongodb://mongo-e2e:27017/')
) {
  console.error('Refusing to seed: this is not the end-to-end test database.');
  process.exit(1);
}

const password = 'synthetic end-to-end passphrase';
const now = new Date();
const client = new MongoClient(uri);
await client.connect();
const db = client.db('nithly_marketing_test');
// Start every run from nothing; the indexes are declared again when the API starts.
for (const { name } of await db.listCollections().toArray()) {
  if (!name.startsWith('system.')) {
    await db.collection(name).deleteMany({});
  }
}

const person = async (label, firstName) => {
  const email = `${label}@e2e.example.test`;
  const _id = randomUUID();
  await db.collection('users').insertOne({
    _id,
    ...passwordIdentity(email),
    email,
    emailVerifiedAt: now,
    firstName,
    lastName: 'Synthetic',
    password: await hashPassword(password),
  });
  return { id: _id, email };
};
const owner = await person('owner', 'Ada');
const member = await person('member', 'Bola');

const orgId = randomUUID();
await db.collection('organizations').insertOne({
  _id: orgId,
  name: 'Riverbend Studio',
  createdBy: owner.id,
  operationId: randomUUID(),
  createdAt: now,
});
await db.collection('memberships').insertMany([
  { _id: randomUUID(), orgId, userId: owner.id, role: 'owner', joinedAt: now },
  { _id: randomUUID(), orgId, userId: member.id, role: 'member', joinedAt: now },
]);
await db.collection('users').updateMany({}, { $set: { lastOrganizationId: orgId } });

const websiteId = randomUUID();
const hostname = 'shop.e2e.test';
await db.collection('websites').insertOne({
  _id: websiteId,
  orgId,
  name: 'Lagos Shop',
  status: 'active',
  createdBy: owner.id,
  createdAt: now,
  updatedAt: now,
  revision: 1,
  operationId: randomUUID(),
  requestDigest: 'e2e',
});
await db.collection('website_domains').insertOne({
  _id: randomUUID(),
  orgId,
  websiteId,
  hostname,
  primary: true,
  status: 'verified',
  createdAt: now,
  verifiedAt: now,
});
await db.collection('website_environments').insertMany(
  ['production', 'development'].map((environment) => ({
    _id: randomUUID(),
    orgId,
    websiteId,
    environment,
    createdAt: now,
  })),
);
// The owner accepted the agreements the test API publishes (compose: TERMS_VERSION, DPA_VERSION).
const acceptedAgreements = {
  termsVersion: 'e2e-1',
  dpaVersion: 'e2e-1',
  decision: 'accepted',
  at: now,
  by: owner.id,
};
await db.collection('privacy_settings').insertOne({
  _id: randomUUID(),
  orgId,
  controllerName: 'Riverbend Studio Ltd',
  privacyEmail: 'privacy@e2e.example.test',
  privacyPolicyUrl: 'https://riverbend.e2e.test/privacy',
  retention: { acceptedDays: 365, spamDays: 30, testDays: 30 },
  agreementsAccepted: acceptedAgreements,
  agreementDecisions: [acceptedAgreements],
  revision: 1,
  updatedBy: owner.id,
  updatedAt: now,
});
await client.close();
console.log(JSON.stringify({ orgId, websiteId, hostname, owner, member, password }));
