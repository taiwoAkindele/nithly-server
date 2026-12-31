# Automation API

A workflow does something when a form accepts a response: it adds tags to the contact, or emails the person a confirmation. Schemas are in `packages/contracts/src/automation.ts`. Endpoints are under `/api/v1/organizations/:orgId`, need a signed-in session, and check the caller's permission ([authorization.md](../authorization.md#automation-access)). Writes need the dashboard `Origin`.

## Workflows: `/workflows`

| Method and path     | Permission           | Does                                                                                                                         |
| ------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `GET /`             | `automation.read`    | A page of workflows, with how often each ran and last ran. `q`, `status` (default `current`: not archived), `formId`, `sort` |
| `GET /options`      | `automation.read`    | Forms, tags and verified host names to choose from. `tags` is null without contact access                                    |
| `POST /`            | `automation.manage`  | Makes a draft. `operationId` makes a repeat return the same one                                                              |
| `GET /:id`          | `automation.read`    | The draft, what is published, and `issues`: what stops it, or limits it                                                      |
| `GET /:id/versions` | `automation.read`    | A page of published versions, newest first: their actions, and who published each when                                       |
| `PATCH /:id`        | `automation.manage`  | Saves the draft at its `revision`. What is on keeps running as published                                                     |
| `POST /:id/publish` | `automation.publish` | Makes a version of the draft at its `revision`; `activate` turns it on too                                                   |
| `POST /:id/pause`   | `automation.manage`  | Turns it off. What hasn't begun is cancelled for good                                                                        |
| `POST /:id/resume`  | `automation.publish` | Turns it on for responses from now                                                                                           |
| `POST /:id/archive` | `automation.manage`  | Turns it off and puts it away                                                                                                |
| `POST /:id/restore` | `automation.manage`  | Brings it back, off                                                                                                          |
| `DELETE /:id`       | `automation.manage`  | Deletes a workflow that has never been on                                                                                    |

Publishing a workflow that adds tags also needs `contacts.edit`: nobody changes contacts through a workflow who couldn't change them directly.

A workspace has at most 100 workflows that aren't archived, and 10 on for one form. A workflow has at most 5 actions and one confirmation email. Only one workflow that is on can confirm responses to a form.

## Which responses count

- A run starts for an **accepted** response to the form, from its hosted page, an embed or the API, alike. Spam starts nothing. If it is later marked not spam, it runs then.
- Every period a workflow was on is recorded, and so is every version. A response runs the workflows that were on **when it arrived**, by the version published then, however late that is worked out. A response from before a workflow was turned on, or while it was paused, never starts a run.
- There is one run for a workflow and a response, whatever is repeated: its ID is made from the two.
- Pausing and archiving cancel what hasn't begun, and nothing brings it back. Marking a response as spam, or restricting it, stops its run too; undoing that carries it on, if the workflow never went off in between.
- A response older than 30 days never starts a run.

## Execution history: `/workflow-runs`

| Method and path | Permission        | Does                                                                                                                         |
| --------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `POST /search`  | `automation.read` | A page of runs, newest first: `workflowId`, `formId`, `status`, `action`, `from`, `to`, `submissionId`, `email`, `contactId` |
| `GET /:runId`   | `automation.read` | One run, with each action's status, reason and attempts, and where its email is                                              |

- Finding runs by response or address also needs `submissions.read`, and by contact `contacts.read`. Without `submissions.read`, `submissionId` in answers is null.
- A run holds no address, answer or message. Searches go in the body, so an address never appears in a web address.
- Counting stops at 10,000 (`capped: true`). So does a workflow's `runs`, which counts the runs its history keeps.
- Runs are kept for 180 days, and erased with their response.

| Run status  | Means                                                    |
| ----------- | -------------------------------------------------------- |
| `waiting`   | An action hasn't finished                                |
| `succeeded` | Every action was done                                    |
| `partial`   | Some were done, and the rest didn't apply                |
| `skipped`   | None applied                                             |
| `failed`    | At least one couldn't be done, or may not have been done |
| `cancelled` | Stopped before anything was done                         |

`reason` is a code. New ones are added over time, so a reader needs words for one it doesn't know; the dashboard's are in `automation-words.ts`.

An email's `delivery` keeps apart what is known:

| Status               | Means                                                                       |
| -------------------- | --------------------------------------------------------------------------- |
| `sent`               | The provider accepted it                                                    |
| `delivered`          | The recipient's mail server accepted it. It may still be in the spam folder |
| `delayed`            | That server isn't accepting it yet                                          |
| `bounced`            | That server refused it for good                                             |
| `complained`         | The person reported it as spam. Gmail never tells                           |
| `blocked`            | The provider doesn't write to this address                                  |
| `failed`, `not_sent` | It didn't go                                                                |
| `unconfirmed`        | It may have gone, and sending again could repeat it, so Nithly doesn't      |

## Confirmation emails: `/workflow-email`

| Method and path               | Permission           | Does                                                                                                    |
| ----------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------- |
| `GET /`                       | `automation.read`    | Whether this workspace's emails go now (below), and today's use                                         |
| `POST /preview`               | `automation.read`    | The email as it would be sent, made by the code that sends it                                           |
| `POST /test`                  | `automation.manage`  | Sends it to the caller's own verified address, and nowhere else. 5 an hour each, 20 a day per workspace |
| `GET /reply-addresses`        | `automation.read`    | Where replies can go                                                                                    |
| `POST /reply-addresses`       | `automation.publish` | Adds one. One's own verified address is ready at once; any other is asked by email                      |
| `DELETE /reply-addresses/:id` | `automation.publish` | Removes one, unless a workflow that is on uses it                                                       |

Writing, publishing and turning on a confirmation never waits for `ready`. While it is anything else, `issues` say so, tags are added as usual, and no email is sent later for a response that came meanwhile:

| Availability  | Means                                                               |
| ------------- | ------------------------------------------------------------------- |
| `ready`       | Emails go                                                           |
| `off`         | Nobody's do yet: sending isn't set up or started on this deployment |
| `not_enabled` | Support turned them off for this workspace                          |
| `held`        | Support or protection stopped this workspace's                      |
| `paused`      | Everyone's are paused                                               |

- **Text only.** No HTML, no merged answers, no images, no tracking. Web addresses are refused in the subject and message. One link may lead to an `https` page on the workspace's own verified websites.
- **Added to every email:** which business sent it and why, whether replies are read, and a link to stop them.
- **Sender:** `fromName`, or the workspace's name when null, always followed by “via Nithly”, from Nithly's own address (`CUSTOMER_EMAIL_FROM`). A chosen name has to share a word with the workspace's name or a verified website, and can't be an address, somebody else's web address or Nithly's name. Otherwise it blocks publishing (`sender_misleading`).
- **Replies** go to an address somebody confirmed. Its link lasts 3 days and says nothing until answered; a workspace can ask 5 a day, and one address is asked 3 times a day at most. A member's own address stops counting when they leave the workspace or change it. An email waiting to go when its reply address is lost isn't sent.

### When one is sent

Checked again before every attempt, in one transaction with every limit:

1. The workspace may send, and nothing is held or paused: this workflow, the workspace or everyone. Nor may the database be one that was just restored.
2. **The person asked for this email**, with the form's box or the integration's `confirmationEmail: true`. Otherwise the action is skipped as `confirmation_not_requested`. The response still counts, and its API key hasn't been revoked.
3. The address is the one the email began with. **A corrected address never redirects a retry**: the retry stops (`recipient_changed`).
4. The person hasn't stopped this business's emails, and the address isn't blocked.
5. There is room: per person (1 per form, 2 per workspace and 3 in all, in 24 hours), per workspace, and for everyone ([runbooks/customer-email.md](../runbooks/customer-email.md#limits)). More than 30 responses in 10 minutes to one form, or with one key, wait their turn. These are the usual numbers; support can change each.
6. It is at most 12 hours since the response; 23 for a retry.

One response has one email: its ID is the provider's idempotency key, and the provider ignores a repeat for 24 hours. That is why nothing is tried later than 23.

### Stopping

Six things, kept apart:

| What                | Whose choice                    | Covers                                            |
| ------------------- | ------------------------------- | ------------------------------------------------- |
| Stop these emails   | The person, by the email's link | One business's confirmations. No other business's |
| Marketing opt-out   | The person                      | Marketing from one business. Never confirmations  |
| Bounced or reported | The provider                    | The address, on the whole provider account        |
| Blocked by Nithly   | Support                         | The address, for every business                   |
| Workflow hold       | Support or protection           | One workflow's emails                             |
| Workspace hold      | Support or protection           | One business's emails                             |

`GET /f/stop-emails/:token`, on the public host, shows the business and a button; opening it changes nothing, because mail programs open links by themselves. `POST` stops the emails: the button, or the mail program's own unsubscribe control (RFC 8058). The token is signed and holds no address.

## Provider reports: `POST /api/v1/public/email-events/resend`

On the public host. Resend signs its reports with Svix, and the official `svix` library checks the signature over the raw body, with a five-minute window ([configuration.md](../configuration.md#email-from-businesses)). An unsigned one gets 400. A signed one always gets 200, understood or not. Each is applied once, in any order, and none makes a record: a report about an erased response changes nothing about a person. Without a secret the endpoint is 404.

## Reply address page: `POST /api/v1/reply-address/read` and `/answer`

For whoever opens the link in the email that asks for a reply address, who needn't have an account. The token travels in the body. 30 requests in 10 minutes per client.

## Errors

| Code                                      | Means                                                                                  |
| ----------------------------------------- | -------------------------------------------------------------------------------------- |
| 409 `stale_workflow`                      | Someone changed it since it was opened                                                 |
| 422 `workflow_incomplete`                 | Its `issues` include a blocking one                                                    |
| 409 `workflow_archived`                   | Restore it first                                                                       |
| 409 `confirmation_exists`                 | Another workflow that is on confirms responses to this form                            |
| 409 `conflict`                            | A published workflow keeps its form; one that has been on can't be deleted             |
| 409 or 503 `email_unavailable`            | The workspace can't send now, or the provider refused                                  |
| 422 `workflow_limit`, `validation_failed` | A limit above; or an input that can't be used, such as another workspace's form or tag |

Changes are audited: made, published, turned on and off, archived, restored, deleted, reply addresses, tests, holds. No address or text is recorded.

## Adding a trigger or an action

Register a definition (`src/modules/automation/definitions.ts`) from its own file in `triggers/` or `actions/`, and add its shape to the contract. The engine, history, limits, erasure and recovery are shared, so a new action is one file and its wording. Actions in a run don't depend on each other; steps in order would be a new version `format`.
