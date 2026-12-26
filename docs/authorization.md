# Authorization

Every workspace operation is decided in one place: `AccessService.require(orgId, userId, permission)` in `src/platform/access/access.service.ts`. Code checks permissions, never roles.

## Permissions

| Permission            | Lets a person                                                                       | Owner | Member |
| --------------------- | ----------------------------------------------------------------------------------- | ----- | ------ |
| `workspace.read`      | See the workspace and its seat usage                                                | ✓     | ✓      |
| `workspace.update`    | Rename the workspace and set its reporting time zone                                | ✓     |        |
| `members.read`        | See the team                                                                        | ✓     | ✓      |
| `members.invite`      | Invite people and resend invitations                                                | ✓     |        |
| `members.remove`      | Remove members                                                                      | ✓     |        |
| `invitations.read`    | See invitations                                                                     | ✓     |        |
| `invitations.manage`  | Cancel invitations                                                                  | ✓     |        |
| `websites.read`       | See websites and their verification status                                          | ✓     | ✓      |
| `websites.create`     | Add websites                                                                        | ✓     |        |
| `websites.update`     | Rename websites and set their domains                                               | ✓     |        |
| `websites.verify`     | See DNS records, get new codes and check domains                                    | ✓     |        |
| `websites.lifecycle`  | Archive and restore websites, and release domains                                   | ✓     |        |
| `integrations.manage` | List, create and revoke website API keys                                            | ✓     |        |
| `forms.read`          | See forms, their versions and embed code                                            | ✓     | ✓      |
| `forms.manage`        | Create, edit, publish, close, archive forms; choose recipients; send test responses | ✓     |        |
| `submissions.read`    | See responses and find a person's records                                           | ✓     |        |
| `submissions.manage`  | Mark spam, correct answers, restrict processing, record consent withdrawals         | ✓     |        |
| `submissions.export`  | Export responses as CSV, and a person's copy as JSON                                | ✓     |        |
| `submissions.delete`  | Delete one response, or every record for an address                                 | ✓     |        |
| `privacy.read`        | See privacy settings, agreements and collection status                              | ✓     |        |
| `privacy.manage`      | Change privacy details and retention; accept or reject the agreements               | ✓     |        |
| `reports.read`        | See conversion reports: counts and names only, no responses                         | ✓     | ✓      |

The list and the role mapping are `permissions` and `rolePermissions` in `packages/contracts/src/index.ts`. Workspace responses carry the caller's `permissions`, and the dashboard shows or hides actions with them. That is a convenience only; the server checks every request.

On the public forms host, a website- and environment-scoped API key grants submission access. Archiving a website revokes all its keys in the archive transaction. See [integration authorization](api/integrations.md).

## Rules

- **Signed in first: 401.** Dashboard handlers are guarded by `SessionGuard` (`src/modules/auth/session.guard.ts`), which checks the session before any input is validated, so a signed-out caller gets `unauthenticated` and learns nothing about its input.
- **Outside the workspace: 404.** No membership answers `not_found`, so a workspace's existence is not revealed.
- **Inside, without the permission: 403** `forbidden`, with a message naming what is not allowed.
- **Deny by default.** A permission not in a role's list is refused.
- **Writes check twice.** A quick check before any slow work (such as a DNS lookup), and a locked check inside the transaction (see [architecture.md](architecture.md#transactions-and-concurrency)).
- **Form definitions and personal data are separate.** Members can read every form and its embed code but no response, export or privacy setting; responses need `submissions.*`. Team notifications go only to people who can read responses, checked again when each email is sent.
- **Support actions aren't permissions.** Placing or lifting a hold on a workspace's collection and recovering a domain are operator scripts run against the database, audited with the actor `support`; no dashboard role can do them.
- **Data rules stay separate.** For example, an owner can't be removed; that is a rule about the data, not a permission.

## Adding a permission

1. Add it to `permissions`, and to the roles that get it in `rolePermissions`, in `packages/contracts/src/index.ts`. Copy both into `nithly-web/src/marketing/contracts.ts`.
2. Add its refusal message in `src/platform/access/access.service.ts` and its label on the Roles page in `nithly-web/src/marketing/workspace-settings.tsx`. Both are typed as complete maps, so the build fails until they are written.
3. Call `require` with it in the service, with `{ session, lock: true }` inside write transactions.
4. Add the route to the policy table in `test/access.test.mjs`. That test lists every route the server registers under `:orgId` and fails if one is missing, then calls each as owner, member and outsider.

## Not built yet

The Administrator role, changing a person's role and transferring ownership are outstanding Phase 1 work. With permissions named, Administrator is a new entry in `rolePermissions`.
