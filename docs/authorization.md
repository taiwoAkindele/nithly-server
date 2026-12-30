# Authorization

Every workspace operation is decided in one place: `AccessService.require(orgId, userId, permission)` in `src/platform/access/access.service.ts`. Code checks permissions, never roles.

## Permissions

| Permission                | Lets a person                                                                                    | Owner | Administrator | Member |
| ------------------------- | ------------------------------------------------------------------------------------------------ | ----- | ------------- | ------ |
| `workspace.read`          | See the workspace and its seat usage                                                             | ✓     | ✓             | ✓      |
| `workspace.update`        | Rename the workspace and set its reporting time zone and currency                                | ✓     | ✓             |        |
| `members.read`            | See the team                                                                                     | ✓     | ✓             | ✓      |
| `members.invite`          | Invite people and resend invitations                                                             | ✓     | ✓             |        |
| `members.remove`          | Remove members                                                                                   | ✓     | ✓             |        |
| `members.access`          | Set a member's contact, campaign and automation access, up to what one has oneself               | ✓     | ✓             |        |
| `members.roles`           | Make someone an administrator, or a member again                                                 | ✓     |               |        |
| `invitations.read`        | See invitations                                                                                  | ✓     | ✓             |        |
| `invitations.manage`      | Cancel invitations                                                                               | ✓     | ✓             |        |
| `websites.read`           | See websites and their verification status                                                       | ✓     | ✓             | ✓      |
| `websites.create`         | Add websites                                                                                     | ✓     | ✓             |        |
| `websites.update`         | Rename websites and set their domains                                                            | ✓     | ✓             |        |
| `websites.verify`         | See DNS records, get new codes and check domains                                                 | ✓     | ✓             |        |
| `websites.lifecycle`      | Archive and restore websites, and release domains                                                | ✓     | ✓             |        |
| `integrations.manage`     | List, create and revoke website API keys                                                         | ✓     | ✓             |        |
| `forms.read`              | See forms, their versions and embed code                                                         | ✓     | ✓             | ✓      |
| `forms.manage`            | Create, edit, publish, close, archive forms; map questions to contact details; choose recipients | ✓     | ✓             |        |
| `submissions.read`        | See responses and find a person's records                                                        | ✓     | ✓             |        |
| `submissions.manage`      | Mark spam, correct answers, restrict processing, record consent withdrawals                      | ✓     | ✓             |        |
| `submissions.export`      | Export responses as CSV, and a person's copy as JSON                                             | ✓     | ✓             |        |
| `submissions.delete`      | Delete one response; erase everything about a person, their contact included                     | ✓     |               |        |
| `privacy.read`            | See privacy settings and collection status                                                       | ✓     | ✓             |        |
| `privacy.manage`          | Change privacy details and retention                                                             | ✓     |               |        |
| `reports.read`            | See conversion reports: counts and names only, no responses                                      | ✓     | ✓             | ✓      |
| `contacts.read`           | See, search and filter contacts, their notes and timelines                                       | ✓     | ✓             | ○      |
| `contacts.create`         | Add contacts                                                                                     | ✓     | ✓             | ○      |
| `contacts.edit`           | Change details, status, tags, notes and marketing preference; restrict processing                | ✓     | ✓             | ○      |
| `contacts.assign`         | Set a contact's owner                                                                            | ✓     | ✓             | ○      |
| `contacts.import`         | Import contacts from a CSV                                                                       | ✓     | ✓             | ○      |
| `contacts.export`         | Export contacts as a CSV                                                                         | ✓     | ✓             | ○      |
| `contacts.delete`         | Delete and restore contacts, and remove anyone's note                                            | ✓     | ✓             | ○      |
| `contacts.settings`       | Rename and delete tags, and manage shared views                                                  | ✓     | ✓             | ○      |
| `campaigns.read`          | See campaigns, their links, goals and results                                                    | ✓     | ✓             | ○      |
| `campaigns.manage`        | Create and change campaigns, their links, assets and names                                       | ✓     | ✓             | ○      |
| `campaigns.budget.read`   | See budgets, spending and costs                                                                  | ✓     | ✓             | ○      |
| `campaigns.budget.manage` | Change budgets and record spending                                                               | ✓     | ✓             | ○      |
| `automation.read`         | See workflows and what they did                                                                  | ✓     | ✓             | ○      |
| `automation.manage`       | Write workflows and test emails; pause, archive and restore                                      | ✓     | ✓             | ○      |
| `automation.publish`      | Turn workflows on, and choose where replies go                                                   | ✓     | ✓             | ○      |

✓ from the role. ○ only when someone gives it to them.

## Contact access

Contacts are personal data, so members start with no contact access; nobody's access grew when contacts arrived. Each of the eight `contacts.*` permissions can be given or taken away for one person, in an invitation or on the Team page. Once set, a person's own contact access replaces their role's entirely, for administrators too. Owners always have all of it. Any contact access includes `contacts.read`.

- You can only give contact access that you have.
- Only owners make someone an administrator, change what an administrator can do, or remove one.
- Nobody changes their own access, and an owner's can't be changed.
- A change applies to the person's next request, and is audited as `member.access_changed`.
- Contacts and responses are authorised separately. Someone who sees a contact but not responses sees that a form was sent, not what it said.

The list and the role mapping are `permissions` and `rolePermissions` in `packages/contracts/src/index.ts`; `effectivePermissions` adds a person's own contact, campaign and automation access. Workspace responses carry the caller's `permissions`, and the dashboard shows or hides actions with them. That is a convenience only; the server checks every request.

On the public forms host, a website- and environment-scoped API key grants submission access. Archiving a website revokes all its keys in the archive transaction. See [integration authorization](api/integrations.md).

## Campaign access

The four `campaigns.*` permissions work the same way, separately from contact access: members start with none, a person's own set replaces their role's, and any of them includes `campaigns.read` (`campaigns.budget.manage` includes `campaigns.budget.read`).

- **Money is checked field by field.** Without `campaigns.budget.read`, budgets, spending, costs and currency are null in every answer and absent from exports. Creating a campaign with a budget needs `campaigns.budget.manage`.
- **People need contact access too.** `campaigns.read` gives counts of new and existing contacts; seeing who they are needs `contacts.read`.
- **Reports show no campaign details without access.** The raw `utm_campaign` stays visible with `reports.read`; a campaign's ID and name don't, and filtering by a campaign is refused.
- A campaign's owner must already see campaigns. Being chosen gives no access.

## Automation access

The three `automation.*` permissions work the same way, separately from the others: members start with none, a person's own set replaces their role's, and any of them includes `automation.read`.

- **Writing isn't sending.** `automation.manage` changes drafts and can stop a workflow. Only `automation.publish` changes what customers get.
- **No way round contact access.** Turning on a workflow that adds tags also needs `contacts.edit`, and tags can be chosen only by people who see contacts.
- **History names nobody.** Finding runs by response or address, or following one to its response, needs `submissions.read`; by contact, `contacts.read`.
- Whether a workspace may email its respondents at all is support's decision, not a permission ([runbooks/customer-email.md](runbooks/customer-email.md)).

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

1. Add it to `permissions`, and to the roles that get it in `rolePermissions`, in `packages/contracts/src/index.ts`. Copy both into `nithly-web/src/api/contracts/`.
2. Add its refusal message in `src/platform/access/access.service.ts` and its label on the Roles page in `nithly-web/src/features/`. Both are typed as complete maps, so the build fails until they are written.
3. Call `require` with it in the service, with `{ session, lock: true }` inside write transactions.
4. Add the route to the policy table in `test/access.test.mjs`. That test lists every route the server registers under `:orgId` and fails if one is missing, then calls each as owner, administrator, member and outsider.

## Not built yet

Transferring ownership, and roles a workspace defines itself.
