# Campaigns API

A campaign is something a business promotes: its aim, dates, tracking links, goals and money, with the results Nithly already records under its names. Campaigns store **no results of their own**: every number is counted from visits, conversions and contact timelines when it is read.

All endpoints are under `/api/v1/organizations/:orgId`, need a signed-in session and check the caller's permission ([authorization.md](../authorization.md)). Writes need the dashboard `Origin`. Schemas are in `packages/contracts/src/campaigns.ts`. Someone outside the workspace gets 404; someone inside without the permission gets 403.

## Endpoints

| Method and path                                        | Permission                                                        | Success                                                                 | Notable errors                                                               |
| ------------------------------------------------------ | ----------------------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `GET /campaigns`                                       | `campaigns.read`                                                  | 200 `campaignPage`, with results for the rows shown                     | 422                                                                          |
| `POST /campaigns`                                      | `campaigns.manage`; `campaigns.budget.manage` to include a budget | 201 `campaignRef`; repeat-safe by `operationId`                         | 403, 422                                                                     |
| `GET /campaigns/options`                               | `campaigns.read`                                                  | 200 `campaignOptions`: people, published forms, websites and currency   |                                                                              |
| `GET /campaigns/for-asset?type=&ref=`                  | `campaigns.read`                                                  | 200 `assetCampaigns`: the campaigns a form or page is in                |                                                                              |
| `GET`, `PATCH /campaigns/:campaignId`                  | read; `campaigns.manage`                                          | 200 `campaignDetail`; a change carries `revision`                       | 409 `stale_campaign`, `campaign_archived`                                    |
| `POST /campaigns/:campaignId/start`, `/end`            | `campaigns.manage`                                                | 200 `campaignDetail`; repeat-safe                                       | 422 (the end date has passed), 409 (ending a draft, or an archived campaign) |
| `POST /campaigns/:campaignId/archive`, `/restore`      | `campaigns.manage`                                                | 200 `campaignDetail`; repeat-safe                                       |                                                                              |
| `GET /campaigns/:campaignId/performance`               | `campaigns.read`                                                  | 200 `campaignPerformance`; `costs` null without `campaigns.budget.read` | 422                                                                          |
| `POST /campaigns/:campaignId/names`, `DELETE /:nameId` | `campaigns.manage`                                                | 200 `campaignDetail`                                                    | 409 `campaign_name_taken`, `conflict` (a link uses it)                       |
| `GET`, `POST /campaigns/:campaignId/assets`, `DELETE`  | read; `campaigns.manage`                                          | 200 `campaignAssets`                                                    | 422                                                                          |
| `PUT /campaigns/:campaignId/budget`                    | `campaigns.budget.manage`                                         | 200 `campaignDetail`                                                    | 409 `stale_campaign`, 422 (`currency`)                                       |
| `GET /campaigns/:campaignId/expenses`                  | `campaigns.budget.read`                                           | 200 `campaignExpenses`, with totals                                     |                                                                              |
| `POST …/expenses`, `PATCH`, `DELETE …/:expenseId`      | `campaigns.budget.manage`                                         | 201, 200; creating is repeat-safe by `operationId`                      | 422 (`currency`)                                                             |
| `GET`, `POST /campaign-links`, `PATCH /:linkId`        | read; `campaigns.manage`                                          | 200 `trackingLinkPage`; 201 and 200 `trackingLink`                      | 409 `campaign_link_exists`, 422                                              |
| `GET /campaign-names/unclaimed`, `POST /preview`       | `campaigns.manage`                                                | 200 `unclaimedNames`; `campaignNamesPreview` with what each would bring | 422                                                                          |
| `POST /campaign-exports`                               | `campaigns.read`; money columns need `campaigns.budget.read`      | 200 `responseExport`, the same single-use download as responses         | 422                                                                          |

Limits per campaign: 50 names, 500 links, 100 assets, 20 goals (`campaignLimits`). Breakdowns list 100 rows and sum the rest.

## States

A state is worked out from stored times in the workspace's time zone when read, so no job can leave one out of date. The first that applies wins:

1. **Archived:** `archivedAt` is set.
2. **Draft:** never started.
3. **Ended:** someone ended it, or `endsOn` has passed.
4. **Scheduled:** started, and `startsOn` is still to come.
5. **Active:** everything else.

- **State never affects counting.** Links in a draft, ended or archived campaign still count.
- Starting an ended campaign clears `endedAt` and keeps the first `startedAt`. Starting one whose end date has passed is refused: change the date first.
- Changing `endsOn` to a later day makes a campaign that ended by date active again. One ended by hand stays ended until started.
- An archived campaign can be read and restored, and nothing else. Restoring returns it to whatever its times say now.
- `endsOn` before `startsOn` is refused.

## Matching

- A visit or response belongs to a campaign when its cleaned `utm_campaign` equals one of the campaign's **names**. Cleaning is the analytics rule ([analytics.md](analytics.md)): `DecSale` and `decsale` match; `dec-sale` and `dec_sale` don't.
- A name belongs to one campaign in a workspace. A unique index decides when two people claim one at once.
- Adding a name brings in everything recorded under it; removing one takes it away. A name one of the campaign's links uses can't be removed.
- A **link** is matched by all five tags, which never change and are unique in the workspace. Traffic with the campaign's name and other tags is in `otherLinks`.
- Tags must equal their cleaned form, and can't hold an email address, a phone number or a long code.
- A destination is `https` on one of the workspace's verified domains, or a published form's own page.
- Records left from the earlier test mode never count, whether or not they have been cleaned up: every query names the production environment.

## What each number means

| Number                | Means                                                                                                                                                                                                                                                                 |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Visits**            | Consented visits that arrived with one of the names. Visits to a form's own page aren't counted, so a link that `leadsTo` a form shows none                                                                                                                           |
| **Conversions**       | Counted conversions credited to it. Several from one person all count; spam doesn't                                                                                                                                                                                   |
| **New contacts**      | People whose first response made their contact, and came from the campaign. Once per contact                                                                                                                                                                          |
| **Existing contacts** | Different people who were already contacts and responded through it, unless it also acquired them in the period                                                                                                                                                       |
| **Conversion rate**   | `conversion.converted` ÷ `conversion.measured`: **different tracked visits** in which someone sent an accepted response, over tracked visits. Two responses in one visit are one. Visits whose outcome can't be relied on are in neither. Reports use the same number |

- `model=converting` (the default) credits the visit a response was sent in; `first` credits the earliest known one. Without analytics consent they are the same. Visits and the rate don't depend on it.
- A visit counts as converted while at least one response sent in it is accepted. Marking its only response spam takes it out of the rate; marking it not spam puts it back. The review, the conversion and the visit change in one transaction, so the rate, conversions, goals, reports and exports always agree.
- `contactsReady` is false until the workspace's history job has finished ([jobs](../runbooks/jobs.md)). `contactsUnknown` counts conversions whose contact was already gone when it ran: they stay unknown, never guessed.

### How much of the period a number covers

`availability` on a campaign, a list row, a link, a goal and an asset says what each number can be relied on for. A number that isn't known is never given as nought without this saying so.

| `state`       | Means                                                                                                                                                             |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `complete`    | The whole period                                                                                                                                                  |
| `partial`     | Only from the day in `from`, in the reporting time zone, or with days missing in between (`gaps`), or both. With `from` null it covers the beginning but has gaps |
| `unavailable` | Nothing was recorded that could tell. The number beside it means nothing: show a dash. `from` is the first day there is, if any                                   |
| `processing`  | Still being brought up to date: reviews are being carried over, or past contacts told apart                                                                       |

- **Visits to a page** are found whatever its capital letters. A page that a website’s rule hides stays on the campaign and counts no new visits ([page addresses](analytics.md#page-addresses)).
- **Any website’s gap counts.** A campaign’s visits can be on every website of the workspace, so visits turned away on one make the campaign’s numbers `partial`.
- **Visits** start with the first visit recorded, or where retention has removed older ones.
- **Days that weren't counted** are in `gaps`, and have `counted: false` in `series`. So has a day without visits on which some were turned away. The rate is `partial` too: the visits that are missing may have been different. Results are compared with the period before only when neither has any, and the method was the same throughout ([reports](reports.md#days-that-werent-counted)).
- **Days on which visits may be missing** are in `possibleGaps`. They change no number ([reports](reports.md#days-that-werent-counted)).
- **A page whose address is hidden isn't counted on its own.** After a clean-up, every page under `/staff` is stored as `/staff/:id`, and nobody can tell any longer which visits came to the campaign's. So the asset says `unavailable`, never the visits of all of them. Until the clean-up it keeps its own earlier visits and is `partial`. The campaign's results come from its links' tags and don't change.
- **The rate** starts later: only after the last visit or response recorded by a server from before responses were linked to their visits. Nothing is reconstructed for older ones. It is worked out from the records each time, so it is right after a deployment or a rollback without anyone setting it.
- **Visits to a campaign shared only through links to forms** are `unavailable`: a form's own page counts none.

### Compared with the period before

`previous` has the same results for the period just before, of the same length. While the period isn't over, both are cut at the same point and `soFar` is true. A result is null when either period isn't `complete` for it. The whole of `previous` is null for everything recorded (`all=true`), and when the campaign had nothing under its names before that period.

### New or existing

The mark is made in the same transaction that connects a response to its contact, under that contact's lock, so simultaneous first responses give one new contact, and repeats change nothing. It is kept on the conversion (`contact`) and on the timeline entry (`acquisition`). A contact added by hand or by import is never new.

### Goals

- A goal is a target for visits, conversions (on every form or chosen ones) or new contacts.
- It uses the **converting** model, and covers the campaign's own dates, whole days in the workspace's time zone, or everything recorded where a date is missing.
- It is counted when read. Changing the dates, or adding a name, changes it at once, for past activity too.
- Responses after the last day still show in the campaign's results, but don't move the goal. Ending or archiving early doesn't shorten it.
- `incomplete` is true for a visits goal that begins before the workspace's visit retention: some of those visits are gone.

### Money

- Whole numbers in the currency's smallest unit, with that currency's own decimals (`{ code, digits }`).
- No currency is assumed. The first amount recorded needs one, from the workspace's setting or the request. It then stays the campaign's. It becomes the workspace's only if the person has `workspace.update`.
- Costs divide the spending dated in the period by the results of the period, or everything by everything (lifetime). They are null when there is nothing to divide by, and when conversions or new contacts aren’t `complete` for the period: part of the results would make each look too dear.
- The CSV export adds, after its earlier columns, the measured and converted visits, the rate, and what visits, the rate and new contacts cover. Cells for numbers that aren't known are empty.
- Without `campaigns.budget.read`, budget, spending, costs, remaining and currency are null in every answer, and the money columns are left out of the file. That is checked again when the file is downloaded.

## Who the contacts are

Counts need `campaigns.read`. The people need `contacts.read` too: `POST /contacts/search` and `/contact-exports` take `campaign: { id, model, contact, from, to, days }` ([contacts.md](contacts.md)), with the same names, period, model and marks as the counts. Without a period it means ever.

The counts can be higher than the list: a new contact stays counted, anonymously, after the person is deleted or erased. A search looks through at most 10,000 of a campaign's people and says `more: true` beyond that; an export then refuses.

## Reports

`reports/conversions`, `/traffic` and `/attribution` take `campaignId`, which needs `campaigns.read`. Rows by campaign carry `record: { id, name }` for callers who have it. For everyone else `record` is null, whether or not a campaign exists; they see the raw `utm_campaign`, as they did before campaigns existed.

## Consent

Campaigns collects nothing new and adds no consent step. It follows what the business has set for each website, and the deployment's switches:

- **Visits** are counted only for people who accepted analytics on a website that counts visits.
- **Responses** get a campaign only through a visit whose visitor accepted analytics. Other responses have no campaign, even when they came from its link.

## Deleting

| Event                               | Conversions | New contacts | Existing contacts | Visits                                                    |
| ----------------------------------- | ----------- | ------------ | ----------------- | --------------------------------------------------------- |
| Response marked spam                | Leaves      | Leaves       | Leaves            | Stays; no longer converted if it was the visit's only one |
| Response deleted or expired         | Stays       | Stays        | Stays             | Stays                                                     |
| Contact deleted for good, or erased | Stays       | Stays        | Leaves            | Stays                                                     |
| Visitor deletes their analytics     | Stays       | Stays        | Stays             | Leaves                                                    |

When a **person** is erased, what stays of their conversions can't be tied to them: the response reference is replaced with a random one, the time is rounded down to 15 minutes, and later dates to the day. The new or existing mark, the form, the website and the campaign tags remain. Someone erased who comes back counts as new, because nothing remembers them.

Removing a member clears them as owner of campaigns (`campaigns.unassign`).

## Errors

Counting stops after 15 seconds. The answer is then 503 `unavailable`, asking for a shorter period, never a partial or empty result. An export that hits it before its first rows answers the same way; later, the download breaks off, so a short file is never mistaken for a whole one.

## Indexes

Migration `0010-campaign-indexes` creates the campaign collections' indexes, and finds visits, conversions and timelines by campaign name. Those three are partial: records without a campaign add nothing to them. Measurements: [../performance.md](../performance.md).
