# Engineering standards

This is the one canonical list of engineering rules for Nithly's marketing platform. It covers both repositories: `nithly-server` (this one) and `nithly-web`. Each rule is short and checkable. The **Enforced by** column names the test, lint rule or CI step that fails when the rule is broken. A rule marked _review_ has no automatic check, so reviewers check it.

The agent instruction files point here and do not repeat it: `AGENTS.md` and `CLAUDE.md` in each repository, and the workspace copies. Explanations live in [architecture.md](architecture.md), [configuration.md](configuration.md), [deployment.md](deployment.md) and the [runbooks](runbooks/).

## 1. Configuration and environments

| Rule                                                                                                                                                                                                                                   | Enforced by                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Configuration comes from the environment, and is validated once at startup in `src/config/config.ts`. Code reads the typed sections `readConfig` returns, never `process.env`.                                                         | `config.test`                                                                      |
| Nothing reads `NODE_ENV`. No database name, domain, behaviour or security rule follows from a deployment's name. A new deployment is configuration only.                                                                               | `config.test` ("NODE_ENV is never read", "a new deployment is configuration only") |
| A local allowance follows from a technical fact about an address, never from a label. Examples: plain HTTP on loopback, Mailpit on the container network, a database without TLS on this machine.                                      | `config.test`                                                                      |
| An invalid configuration names the variables and never their values. Startup stops before connecting.                                                                                                                                  | `config.test`, `startup.test`                                                      |
| A new variable needs a typed section, a validation rule, an entry in [configuration.md](configuration.md) and one in `.env.example`. Add no flag that merely names a deployment, such as "protected", "production" or a deployment ID. | _review_                                                                           |

## 2. Migrations and data changes

| Rule                                                                                                                                                   | Enforced by                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| Every schema, index or data change is a migration in `src/migrations/`. Identifiers are `NNNN-name`, in order, and never renamed once released.        | `migrations.test`                                     |
| A migration is safe to run again: idempotent, and in batches where it touches many records.                                                            | _review_; `migrations.test` (rerun and failure cases) |
| The application applies pending migrations at startup, under the lock, before it serves requests or runs jobs. It is not ready until they are applied. | `migrations.test`                                     |
| Anything that removes or irreversibly changes data is a separate migration marked `destructive`. It never runs at startup.                             | `migrations.test`                                     |
| Changes are made in steps (expand, backfill, use, then contract), so the previous version keeps working during a rolling deployment.                   | _review_                                              |
| A repository declares the document types of its collections. Indexes are declared only in migrations.                                                  | `architecture.test` (collection manifest)             |

## 3. Authentication, authorisation and tenancy

| Rule                                                                                                                                                                                                 | Enforced by                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Every route requires a session unless it is marked `@Public('<reason>')`. The public routes are exactly the reviewed list in `test/route-list.mjs`.                                                  | `routes.test`                                          |
| Permission checks go through `AccessService.require` or `find`, by permission name, never by role name. A role is a set of permissions (`rolePermissions` in the contracts).                         | `access.test`; _review_                                |
| Each tenant collection is reached only through `tenant(collection, scope)`. The scope is a `WorkspaceScope` from the access check, or a `systemScope` or `crossTenant` scope with a reviewed reason. | `tenancy.test`, `architecture.test` (`reviewedScopes`) |
| A new system or cross-tenant scope, or a new reason, adds an entry to `reviewedScopes`, which is a review point.                                                                                     | `architecture.test`                                    |
| Public intake derives the workspace from the form's public ID on the server. A tenant ID sent by a client authorises nothing.                                                                        | `public-boundary.test`, `submissions.test`             |
| Adding a route adds its cross-tenant case. Outsiders get 404, and members without the permission get 403.                                                                                            | `tenancy.test`, `access.test`                          |

## 4. Modules and boundaries

| Rule                                                                                                                                                                                                                                               | Enforced by                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| Each feature folder under `src/modules` belongs to one bounded context (`scripts/module-contexts.mjs`).                                                                                                                                            | `architecture.test`         |
| Across contexts, a folder is imported only through its `index.ts`. Within a context, folders may share repositories.                                                                                                                               | ESLint (`eslint.config.js`) |
| A module owns its collections and declares them in `test/collection-manifest.mjs`, with tenant, personal-data and response-erasure columns. Only `*.repository.ts` files call `.collection()`. Other code goes through a repository, with a scope. | `architecture.test`; ESLint |
| Shared, product-neutral code lives in `src/common` or `src/platform`. Shared layers (`common`, `config`, `core`, `database`, `migrations`, `platform`) import no feature module. Scripts use modules through their `index.ts`.                     | ESLint                      |
| The module graph has no cycles (no `forwardRef`).                                                                                                                                                                                                  | Nest startup; _review_      |
| A transaction body is safe to rerun and calls nothing outside MongoDB, such as DNS or email.                                                                                                                                                       | _review_                    |

## 5. Events, jobs and personal data

| Rule                                                                                                                                                                                       | Enforced by                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Downstream work reacts to an event published inside the transaction that caused it (`Events.publish`). It is never called directly from the producer.                                      | `events.test`; _review_                                                                                                   |
| A job carries its workspace and identifiers only: never personal data, secrets or message content. It re-checks permission, consent and existence when it runs.                            | `events.test`, `notifications.test`, `journey.test` (leak sweep)                                                          |
| A job is idempotent under retries. Its key is `<jobType>:<subjectId>`.                                                                                                                     | `jobs.test`                                                                                                               |
| A module that keeps anything about a response registers an erasure participant (`src/platform/erasure`), and marks its collections `response: 'erased'` or `'anonymised'` in the manifest. | `personal-data.test` ("every module that keeps something about a response takes part in erasing it"), `architecture.test` |
| Deleted personal data is never recreated by a queued or running job.                                                                                                                       | `personal-data.test`, `notifications.test`                                                                                |

## 6. Logging, errors and headers

| Rule                                                                                                                                                                                                                                                  | Enforced by                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Logs are JSON lines with only the fields in `LogFields` (`src/platform/logging/logger.ts`). Values are codes, identifiers, route templates or numbers. Never messages, paths with values, query strings, bodies, cookies, addresses or personal data. | `startup.test` (logger), `journey.test` (leak sweep)            |
| Errors use one shape (`code`, `message`, `requestId`, optional `fields`) and never echo input.                                                                                                                                                        | `http.test`, route tests                                        |
| Every request has a correlation ID. One supplied by a proxy is kept only when that proxy is trusted.                                                                                                                                                  | `http.test`                                                     |
| The API sets its own headers (helmet). The dashboard's headers are the policy in `nithly-web/deploy/security-headers.json`, which every host serving the dashboard must apply.                                                                        | `http.test`; web `layout.e2e` and `pnpm headers:check` (web CI) |

## 7. API contract

| Rule                                                                                                                                                                                                                                                                     | Enforced by                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| The server owns the contract: `packages/contracts`, exported as `contract/api-contract.json` by `pnpm contract:export`.                                                                                                                                                  | `pnpm contract:check` (server CI) |
| The dashboard keeps its own schemas (`src/api/contracts`) and a copy of the exported file. Its parity test compares them. There is no shared package, Git dependency or cross-repository build.                                                                          | web `contracts.parity.test`       |
| Changing a contract: change the server and export, copy `contract/api-contract.json` into `nithly-web/contract/`, then update the dashboard's schemas until parity passes. A breaking change gets a new endpoint or version under `/api/v1` and is not silently changed. | _review_                          |

## 8. Dashboard (`nithly-web`)

| Rule                                                                                                                                                   | Enforced by                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ |
| Feature code lives in `src/features/<feature>`. Shared layers (`src/api`, `components`, `hooks`, `layouts`, `lib`) never import features or `src/app`. | ESLint                               |
| All HTTP goes through `src/api/transport.ts`, and every response is validated against the contract schemas.                                            | ESLint (`fetch` is banned elsewhere) |
| UI permission checks use `can(permission)`, never role names. They are convenience only: the server decides.                                           | _review_                             |
| Server data comes from route loaders and actions. Nothing personal or secret goes in browser storage. No state library is added.                       | _review_                             |
| The API is reached on the relative `/api` path of the dashboard's own origin. No API URL is built into the bundle.                                     | _review_; `vite.config.ts`           |
| Under the dashboard's Content Security Policy, a change that needs a new source changes `deploy/security-headers.json` and says why.                   | web `layout.e2e` (no CSP violations) |

## 9. Testing and tooling

| Rule                                                                                                                                                                                                                     | Enforced by                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Destructive tests run only on disposable infrastructure: the test replica set, or the in-memory `e2e` compose profile. Seeds refuse any other database.                                                                  | `scripts/e2e-seed.mjs`; _review_                                   |
| Test data is synthetic, on reserved domains (`.test`, `.example`, `.invalid`, `example.com`).                                                                                                                            | `support:provision-synthetic`, `nithly-web/e2e/deployed/target.ts` |
| A maintenance script starts no HTTP server and no jobs, and sends no email. It names its target, changes nothing without `--apply`, and needs `--confirm <database>` to apply.                                           | `tooling.test`                                                     |
| The deployed browser mode checks its target before signing in, never resets or bypasses anything, and cleans up only its own records ([nithly-web/docs/deployed-testing.md](../../nithly-web/docs/deployed-testing.md)). | _review_                                                           |
| A test is never weakened to make a change pass. A flaky test is fixed or reported.                                                                                                                                       | _review_                                                           |
| No dependency is added or upgraded without approval. pnpm only, with a frozen lockfile in CI.                                                                                                                            | CI (`--frozen-lockfile`)                                           |

## 10. Scope

No microservices, Redis, second database, ORM, shared package or separate-origin authentication, and no speculative abstraction, without a stated need and the owner's approval.
