import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import { contexts } from './scripts/module-contexts.mjs';

const folders = Object.values(contexts).flat();

const throughIndex = (others, prefix) =>
  others.map((folder) => ({
    group: [`${prefix}${folder}/*`, `!${prefix}${folder}/index.js`],
    message: `Import the ${folder} module through its public interface, ${prefix}${folder}/index.js.`,
  }));

/** Each context may use its own folders freely, and others only through their index.ts. */
const contextBoundaries = Object.values(contexts).map((own) => ({
  files: own.map((folder) => `src/modules/${folder}/**/*.ts`),
  rules: {
    'no-restricted-imports': [
      'error',
      {
        patterns: throughIndex(
          folders.filter((folder) => !own.includes(folder)),
          '../',
        ),
      },
    ],
  },
}));

/** Scope issuers: a scope is never built from an identifier a caller supplies. */
const scopeIssuers = {
  selector:
    "MemberExpression[object.name='WorkspaceScope'][property.name=/^for(Member|System)$/], MemberExpression[object.name='CrossTenantScope'][property.name='issue']",
  message:
    'Scopes are issued by AccessService (members), systemScope or crossTenant only. See src/platform/access/scopes.ts.',
};

export default defineConfig(
  globalIgnores(['**/dist/**', '**/coverage/**', '.local/**']),
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: { globals: globals.node },
    rules: { curly: ['error', 'all'] },
  },
  {
    files: ['src/**/*.ts', 'packages/*/src/**/*.ts'],
    languageOptions: {
      parserOptions: { experimentalDecorators: true, emitDecoratorMetadata: true },
    },
    rules: { '@typescript-eslint/consistent-type-imports': 'error' },
  },
  ...contextBoundaries,
  {
    // Shared layers never depend on features.
    files: [
      'src/common/**/*.ts',
      'src/config/**/*.ts',
      'src/core/**/*.ts',
      'src/database/**/*.ts',
      'src/migrations/**/*.ts',
      'src/platform/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/modules/**'],
              message: 'Shared code must not import feature modules.',
            },
          ],
        },
      ],
    },
  },
  {
    // Support tools compose modules like the application does: through public interfaces.
    files: ['src/scripts/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['../modules/*/*', '!../modules/*/index.js'],
              message: 'Scripts use modules through their public interface (index.js).',
            },
          ],
        },
      ],
    },
  },
  {
    // Only repositories reach collections; services go through them, with a scope.
    files: [
      'src/modules/**/*.ts',
      'src/platform/**/*.ts',
      'src/common/**/*.ts',
      'src/scripts/**/*.ts',
    ],
    ignores: ['**/*.repository.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.property.name='collection']",
          message: 'Collections are reached through their module’s repository.',
        },
        scopeIssuers,
      ],
    },
  },
  {
    files: ['src/platform/access/access.service.ts', 'src/platform/access/scopes.ts'],
    rules: { 'no-restricted-syntax': 'off' },
  },
);
