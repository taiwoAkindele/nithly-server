import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { contexts } from '../scripts/module-contexts.mjs';
import { collections } from './collection-manifest.mjs';
import { baselineIndexes } from '../dist/migrations/0001-baseline-indexes.js';
import { apiKeyIndexCollection } from '../dist/migrations/0003-api-key-indexes.js';
import { analyticsIndexes } from '../dist/migrations/0005-analytics-indexes.js';
import { analyticsDeletionKeyIndexes } from '../dist/migrations/0006-analytics-deletion-keys.js';
import { contactCollectionIndexes } from '../dist/migrations/0007-contact-indexes.js';
import { campaignCollectionIndexes } from '../dist/migrations/0010-campaign-indexes.js';
import { automationCollectionIndexes } from '../dist/migrations/0014-automation-indexes.js';
import { mailRecordIndexes } from '../dist/migrations/0015-mail-records.js';
import { sendingSafetyIndexes } from '../dist/migrations/0016-sending-safety.js';
import { deletionRequestIndexes } from '../dist/migrations/0017-deletion-requests.js';
import { consentedVisitIndexes } from '../dist/migrations/0018-consented-visits.js';
import { visitOutcomeIndexes } from '../dist/migrations/0012-visit-outcomes.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = join(root, 'src');

const files = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return files(path);
    }
    return entry.name.endsWith('.ts') ? [path] : [];
  });

test('every feature folder belongs to exactly one bounded context', () => {
  const folders = readdirSync(join(source, 'modules'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name)
    .sort();
  const assigned = Object.values(contexts).flat();
  assert.deepEqual([...assigned].sort(), folders);
  assert.equal(new Set(assigned).size, assigned.length);
});

/**
 * Every scope that isn't a member's, and why: a system process acting on one workspace named by a
 * trusted record, or one of the few reads that span workspaces by design. Adding one means
 * changing this list, on purpose, in review (and docs/architecture.md).
 */
const reviewedScopes = {
  'modules/analytics/collection-check.ts': ['systemScope:support_tool'],
  'modules/analytics/limits.ts': ['systemScope:support_tool'],
  'modules/reports/address-cleanup.ts': ['systemScope:support_tool'],
  'modules/websites/website-catalog.ts': ['crossTenant:tracking_lookup', 'systemScope:analytics'],
  'modules/api-keys/api-key-records.ts': ['crossTenant:api_key_lookup'],
  'modules/automation/automation-upkeep.ts': [
    'crossTenant:automation_reconcile',
    'crossTenant:support_tool',
    'systemScope:job',
  ],
  'modules/automation/engine.ts': ['systemScope:job'],
  'modules/automation/triggers/form-response.ts': ['systemScope:job'],
  'modules/automation/workflow-email.ts': ['systemScope:job'],
  'modules/campaigns/campaigns.service.ts': ['systemScope:job'],

  'modules/analytics/visit-deletions.ts': [
    'crossTenant:recovery',
    'crossTenant:visit_deletion',
    'systemScope:deletion',
    'systemScope:recovery',
  ],
  'modules/messaging/email-control.ts': ['crossTenant:support_tool', 'systemScope:support_tool'],
  'modules/messaging/email-health.ts': ['crossTenant:email_health'],
  'modules/messaging/email-policy.ts': ['crossTenant:email_protection'],
  'modules/messaging/messaging-recovery.ts': [
    'crossTenant:ledger_copy',
    'crossTenant:recovery',
    'systemScope:recovery',
  ],
  'modules/api-keys/api-key-recovery.ts': ['crossTenant:recovery'],
  'modules/automation/automation-recovery.ts': ['crossTenant:recovery', 'systemScope:recovery'],
  'modules/form-catalog/form-recovery.ts': ['crossTenant:recovery'],
  'modules/organizations/team-recovery.ts': ['crossTenant:recovery', 'systemScope:recovery'],
  'modules/privacy/collection-recovery.ts': ['systemScope:recovery'],
  'modules/messaging/provider-reports.ts': ['systemScope:email_report'],
  'modules/messaging/reply-addresses.ts': [
    'crossTenant:reply_address_link',
    'systemScope:email_link',
  ],
  'modules/messaging/stop-links.ts': ['systemScope:email_link'],
  'modules/contacts/contact-imports.ts': ['crossTenant:retention_sweep', 'systemScope:job'],
  'modules/contacts/contact-organising.ts': ['systemScope:job'],
  'modules/contacts/contact-recovery.ts': [
    'crossTenant:ledger_copy',
    'crossTenant:recovery',
    'systemScope:recovery',
  ],
  'modules/contacts/contact-sync.ts': ['systemScope:job'],
  'modules/suppressions/suppressions.service.ts': [
    'crossTenant:ledger_copy',
    'crossTenant:recovery',
    'systemScope:recovery',
  ],
  'platform/erasure/deletion-recovery.ts': ['systemScope:recovery'],
  'platform/erasure/deletions.ts': ['systemScope:deletion'],
  'modules/contacts/contact-upkeep.ts': [
    'crossTenant:contacts_reconcile',
    'crossTenant:retention_sweep',
    'systemScope:job',
  ],
  'modules/form-catalog/form-catalog.ts': [
    'crossTenant:public_form_lookup',
    'systemScope:public_form',
  ],
  'modules/notifications/notifications.service.ts': ['systemScope:job'],
  'modules/organizations/organizations.service.ts': [
    'crossTenant:invitation_link',
    'crossTenant:own_memberships',
    'systemScope:invitation',
    'systemScope:workspace_creation',
  ],
  'modules/privacy/collection-gate.ts': ['crossTenant:retention_sweep'],
  'modules/privacy/privacy.service.ts': ['crossTenant:support_tool', 'systemScope:support_tool'],
  'modules/responses/responses.service.ts': ['crossTenant:export_ticket'],
  'modules/retention/retention.service.ts': ['crossTenant:retention_sweep', 'systemScope:job'],
  'modules/submissions/submissions.service.ts': ['systemScope:api_key'],
  'modules/submissions/visit-upkeep.ts': ['crossTenant:visits_reconcile', 'systemScope:job'],
  'modules/websites/domain-recovery.service.ts': [
    'crossTenant:support_tool',
    'crossTenant:verified_domain_uniqueness',
    'systemScope:support_tool',
  ],
  'modules/organizations/synthetic-workspace.ts': ['systemScope:support_tool'],
  'scripts/clean-deliveries.ts': ['crossTenant:support_tool', 'systemScope:support_tool'],
};

test('system and cross-tenant scopes are issued only where reviewed, for reviewed reasons', () => {
  const found = {};
  const call = /\b(systemScope|crossTenant)\(\s*(?:[^,()]+,\s*)?'([a-z_]+)'\s*\)/g;
  for (const file of files(source)) {
    const name = relative(source, file).replaceAll('\\', '/');
    if (name === 'platform/access/scopes.ts') {
      continue;
    }
    const text = readFileSync(file, 'utf8');
    const uses = [...text.matchAll(call)].map(([, kind, reason]) => `${kind}:${reason}`);
    // A call whose reason isn't a literal can't be reviewed here.
    const calls = text.match(/\b(systemScope|crossTenant)\(/g)?.length ?? 0;
    const imports = text.match(/import \{[^}]*\b(systemScope|crossTenant)\b[^}]*\}/g)?.length ?? 0;
    assert.equal(calls, uses.length, `${name}: every scope names its reason as a literal`);
    if (uses.length > 0) {
      found[name] = [...new Set(uses)].sort();
    }
    assert.ok(imports <= 1, name);
  }
  assert.deepEqual(found, reviewedScopes);

  // The check whether analytics is on takes a workspace's ID from an operator. So only the support
  // command may use it, never a route or a job, and its scope is for one read and no write.
  const users = files(source)
    .filter((file) => /\bCollectionCheck\b/.test(readFileSync(file, 'utf8')))
    .map((file) => relative(source, file).replaceAll('\\', '/'));
  assert.deepEqual(users.sort(), [
    'modules/analytics/analytics.module.ts',
    'modules/analytics/collection-check.ts',
    'modules/analytics/index.ts',
    'scripts/analytics-check.ts',
  ]);
  const check = readFileSync(join(source, 'modules/analytics/collection-check.ts'), 'utf8');
  assert.equal(check.match(/\bscope\b/g)?.length, 2, 'made once, used once');
  assert.match(check, /this\.websites\.trackingIds\(scope, websiteId\)/);
  assert.doesNotMatch(check, /\.(insert|update|delete|replace|bulkWrite|findOneAnd)\w*\(/);
});

test('the collection manifest covers every collection, and tenant ones need a scope', () => {
  const indexed = [
    ...new Set([
      ...baselineIndexes.map(([collection]) => collection),
      apiKeyIndexCollection,
      ...Object.keys(analyticsIndexes),
      ...Object.keys(analyticsDeletionKeyIndexes),
      ...Object.keys(contactCollectionIndexes),
      ...Object.keys(campaignCollectionIndexes),
      ...Object.keys(visitOutcomeIndexes),
      ...Object.keys(automationCollectionIndexes),
      ...Object.keys(mailRecordIndexes),
      ...Object.keys(sendingSafetyIndexes),
      ...Object.keys(deletionRequestIndexes),
      ...Object.keys(consentedVisitIndexes),
      // One document each, found by its _id.
      'analytics_counting',
      'email_settings',
      'mail_settings',
      'platform_state',
    ]),
  ].sort();
  assert.deepEqual(indexed, Object.keys(collections).sort());

  // A repository hands out a tenant collection only from a method that takes a scope; a getter
  // (which needs none) is allowed for collections without a workspace.
  const repositories = files(source).filter((file) => file.endsWith('.repository.ts'));
  const checked = new Set();
  for (const file of repositories) {
    const text = readFileSync(file, 'utf8');
    for (const [, name, collection] of text.matchAll(
      /\n {2}(?:get )?(\w+)\([^)]*\) \{\n\s+return (?:tenant\()?this\.database\.collection<\w+>\('([a-z_]+)'\)/g,
    )) {
      const entry = collections[collection];
      assert.ok(entry, `${collection} is in the manifest`);
      const scoped = new RegExp(`\\n  ${name}\\(scope: Scope\\) \\{\\n\\s+return tenant\\(`).test(
        text,
      );
      assert.equal(scoped, entry.tenant, `${relative(source, file)}: ${name}`);
      checked.add(collection);
    }
  }
  assert.deepEqual([...checked].sort(), Object.keys(collections).sort());

  // Respondents' personal data is always something erasing a response removes.
  for (const [name, entry] of Object.entries(collections)) {
    if (entry.personal === 'respondents') {
      assert.equal(entry.response, 'erased', name);
    }
    if (entry.personal === 'contacts') {
      assert.ok(['erased', 'kept'].includes(entry.person), name);
    }
  }
});
