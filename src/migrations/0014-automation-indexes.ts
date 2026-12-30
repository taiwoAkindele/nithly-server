import type { CreateIndexesOptions, IndexSpecification } from 'mongodb';
import type { Migration } from '../database/migrations.js';

const ttl = { expireAfterSeconds: 0 };
const present = (field: string) => ({ partialFilterExpression: { [field]: { $exists: true } } });

/**
 * Automation and the email it sends: their lists, what there may only be one of, and what expires.
 * Creates indexes on new collections, and changes no existing record.
 */
export const automationCollectionIndexes: Record<
  string,
  readonly (readonly [IndexSpecification, CreateIndexesOptions])[]
> = {
  workflows: [
    [
      { orgId: 1, operationId: 1 },
      { unique: true, name: 'workflow_operation' },
    ],
    [
      { orgId: 1, exclusiveKeys: 1 },
      { unique: true, name: 'workflow_exclusive', ...present('exclusiveKeys.0') },
    ],
    [{ orgId: 1, updatedAt: -1 }, {}],
    [{ orgId: 1, triggerKey: 1, status: 1 }, {}],
  ],
  workflow_versions: [
    [
      { orgId: 1, workflowId: 1, version: -1 },
      { unique: true, name: 'workflow_version' },
    ],
  ],
  workflow_activations: [
    [{ orgId: 1, triggerKey: 1, from: 1 }, {}],
    // A workflow is on once at most: only a period without an end is in this index.
    [
      { orgId: 1, workflowId: 1, to: 1 },
      { unique: true, name: 'workflow_activation_open' },
    ],
  ],
  workflow_runs: [
    [{ orgId: 1, createdAt: -1, _id: -1 }, {}],
    [{ orgId: 1, workflowId: 1, createdAt: -1, _id: -1 }, {}],
    [{ orgId: 1, formId: 1, createdAt: -1, _id: -1 }, {}],
    [{ orgId: 1, subjectId: 1 }, {}],
    [
      { orgId: 1, workflowId: 1, createdAt: -1 },
      { name: 'run_problems', partialFilterExpression: { status: 'failed' } },
    ],
    [
      { orgId: 1, activationId: 1 },
      { name: 'run_waiting_activation', partialFilterExpression: { status: 'waiting' } },
    ],
    [
      { updatedAt: 1 },
      { name: 'run_waiting_quiet', partialFilterExpression: { status: 'waiting' } },
    ],
    [{ purgeAt: 1 }, ttl],
  ],
  email_messages: [
    [{ orgId: 1, responseId: 1 }, {}],
    [{ updatedAt: 1 }, { name: 'email_sending', partialFilterExpression: { status: 'sending' } }],
    [{ purgeAt: 1 }, ttl],
  ],
  email_stops: [[{ orgId: 1 }, {}]],
  reply_addresses: [
    [
      { orgId: 1, email: 1 },
      { unique: true, name: 'reply_address_email' },
    ],
    [{ proof: 1 }, { unique: true, name: 'reply_address_proof', ...present('proof') }],
  ],
  email_workspaces: [
    [{ orgId: 1 }, { unique: true }],
    [{ 'hold.at': 1 }, { name: 'email_held', ...present('hold.at') }],
  ],
  email_suppressions: [[{ purgeAt: 1 }, ttl]],
  email_recipients: [[{ expiresAt: 1 }, ttl]],
  email_days: [
    [{ owner: 1, day: 1 }, { unique: true }],
    [{ expiresAt: 1 }, ttl],
  ],
  email_events: [[{ expiresAt: 1 }, ttl]],
};

export const addAutomationIndexes: Migration = {
  id: '0014-automation-indexes',
  description: 'Create the indexes of workflows, their runs and the email they send',
  apply: async ({ db }) => {
    for (const [collection, indexes] of Object.entries(automationCollectionIndexes)) {
      for (const [keys, options] of indexes) {
        await db.collection(collection).createIndex(keys, options);
      }
    }
  },
};
