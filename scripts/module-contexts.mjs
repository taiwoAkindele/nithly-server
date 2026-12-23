/**
 * Bounded contexts: the feature folders under src/modules that share their data freely. Across
 * contexts, a folder is reached only through its index.ts (its public interface). See
 * docs/architecture.md. Read by eslint.config.js and test/architecture.test.mjs, which checks that
 * every folder is listed.
 */
export const contexts = {
  identity: ['auth', 'account', 'organizations'],
  websites: ['websites'],
  forms: ['form-catalog', 'forms', 'hosted-forms'],
  responses: ['submissions', 'responses', 'personal-data', 'retention'],
  notifications: ['notifications'],
  privacy: ['privacy'],
};
