# AGENTS.md: nithly-server

Instructions for coding agents working in this repository: Nithly's marketing API (NestJS 11 on Express 5, MongoDB replica set, Zod contracts, strict TypeScript).

- **Rules.** The engineering rules are in [docs/engineering-standards.md](docs/engineering-standards.md), the one canonical list for both repositories. Follow it, and keep the check named for each rule passing. This file doesn't repeat it.
- **Context.** Product and security context is in `../nithly-web/docs/marketing/` (PRD, SAD, SEC; SEC governs conflicts). The workspace-level `AGENTS.md` and `CLAUDE.md` hold the full project instructions when this repository sits in the Nithly workspace.
- **Background.** [docs/architecture.md](docs/architecture.md), [docs/configuration.md](docs/configuration.md), [docs/deployment.md](docs/deployment.md) and `docs/runbooks/`.

## Owner rules

- Investigate first, propose, and wait for approval before changing code. Approval covers only the scope described.
- Destructive or high-impact actions need their own approval: deleting, migrations against non-disposable databases, deployment, live email.
- No Git write operations: no commit, push, branch, stash or reset. Read-only inspection is fine.
- Use pnpm only. Add or upgrade no dependency without approval.
- Use synthetic data only. Never put secrets or personal data in code, tests, logs or fixtures.

## Commands

| Command                                  | Does                                                                                                       |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `pnpm build`                             | Compile the contracts package and the server                                                               |
| `pnpm lint`, `pnpm format:check`         | ESLint (including module boundaries and scope issuers) and Prettier                                        |
| `pnpm contract:export`, `contract:check` | Write or check `contract/api-contract.json` (after `pnpm build`)                                           |
| `pnpm test:integration`                  | The integration suite against `.env.test`'s replica set (after `pnpm build`). Or use Docker: see README.md |
| `pnpm dev`                               | Watch mode (normally through `docker compose up`)                                                          |
| `pnpm db:status`, `pnpm db:migrate`      | Migration history, and applying migrations by hand ([runbook](docs/runbooks/migrations.md))                |

The integration suite signs in often. Password sign-in is limited to 40 attempts per 5 minutes per address, so running the suite twice within 5 minutes produces false 429 failures.
