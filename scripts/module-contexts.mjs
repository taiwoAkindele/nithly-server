/**
 * Bounded contexts: the feature folders under src/modules that share their data freely. Across
 * contexts, a folder is reached only through its index.ts (its public interface). See
 * docs/architecture.md. Read by eslint.config.js and test/architecture.test.mjs, which checks that
 * every folder is listed.
 */
export const contexts = {
  identity: ['auth', 'account', 'organizations'],
  websites: ['websites'],
  integrations: ['api-keys'],
  forms: ['form-catalog', 'forms', 'hosted-forms'],
  responses: ['submissions', 'responses', 'personal-data', 'retention', 'reports'],
  notifications: ['notifications'],
  privacy: ['privacy'],
  analytics: ['analytics'],
  suppressions: ['suppressions'],
  contacts: ['contacts'],
  campaigns: ['campaign-catalog', 'campaigns'],
  messaging: ['messaging'],
  automation: ['automation'],
};
