# Reports API

Endpoints need a signed-in session and check the caller's permission ([authorization.md](../authorization.md)). Writes need the dashboard `Origin`. Schemas are in `packages/contracts`.

| Method and path                                 | Permission         | Query or body                                                            | Success                 | Notable errors                  |
| ----------------------------------------------- | ------------------ | ------------------------------------------------------------------------ | ----------------------- | ------------------------------- |
| `GET /organizations/:orgId/reports/conversions` | `reports.read`     | `from` and `to` (`YYYY-MM-DD`), or `days` (1–366); `websiteId`, `formId` | 200 `conversionReport`  | 404 (workspace or website), 422 |
| `GET /organizations/:orgId/reporting-settings`  | `workspace.read`   |                                                                          | 200 `reportingSettings` | 404                             |
| `PUT /organizations/:orgId/reporting-settings`  | `workspace.update` | `reportingTimeZone`, `currency` (optional)                               | 200 `reportingSettings` | 403, 422                        |

Owners and members hold `reports.read`. A report holds counts and names only: no responses, emails or answers.

## What counts

- A conversion is created with an accepted response, in the same transaction. Spam never has a counted one, and neither do records left from the earlier test mode.
- Marking a response spam voids its conversion; marking it not spam restores it, or creates it if the response was spam on arrival. Reports count `status: 'counted'` only, so they change with these reviews.
- Deleting a response, at the person's request or by retention, keeps its conversion counted with `responseDeletedAt`. Past reports don't change.
- `occurredAt` is when the response was received.

## The period

- Calendar days in the workspace's reporting time zone, both ends included, at most 366 days (`responseRangeDaysLimit`).
- `from` and `to` together, or `days` for the last that many days including today, or neither for the last 30 days. Anything else is 422 `validation_failed`.
- Periods of up to 92 days (`reportDailyDaysLimit`) count by day; longer ones by month. A month bucket starts on the 1st, except the first, which starts on `from`. Every bucket is listed, empty ones included.
- Day edges are worked out with the platform's `Intl` data (`src/common/calendar.ts`), including daylight-saving changes and the rare zone that skips midnight, where the day starts at its first instant.

## The `conversionReport` response

- `timeZone`, `from`, `to`, `interval` (`day` or `month`), `total`.
- `series`: `{ start, count }` per bucket.
- `byWebsite` and `byForm`: the 100 largest (`reportRowsLimit`), most first, with `archived`; `otherWebsites` and `otherForms` sum the rest.
- `bySource`: `hosted`, `embed`, `api`, and `unknown` for conversions counted before this release kept the entry point; only sources with conversions are listed.
- `websites`: up to 500 of the workspace's websites, active first, for the filter.

## Traffic and attribution

All three reports also take `campaignId`, for callers with `campaigns.read`, and rows by campaign carry its `record` for them only ([campaigns.md](campaigns.md#reports)).

They take the same period and `websiteId` as conversion reports. The attribution report also takes `formId`; visits can't be tied to one form, so the traffic report doesn't. Both, count production only, and use the same time zone and buckets.

- **`GET /organizations/:orgId/reports/traffic`** (`reports.read`): `trafficReport`, built from consented visits. It returns:
  - distinct visitors, visits and page views, by day or month
  - `conversion`: `converted` ÷ `measured` is the **conversion rate**, the share of tracked visits in which someone sent an accepted response. A visit counts once, however many responses it brought, and stops counting when its only response is marked spam. Visits whose outcome can't be relied on are in neither number
  - `availability`: how much of the period `visits` and the `rate` cover, as for [campaigns](campaigns.md#how-much-of-the-period-a-number-covers)
  - the top 100 landing pages, channels, sources (UTM source, else the referring site), campaigns and devices
- **`GET /organizations/:orgId/reports/attribution?model=first|converting`** (`reports.read`, default `converting`): `attributionReport`, built from counted conversions. It returns:
  - conversions by channel, source, campaign and landing page under that model
  - `unattributed.noSource`: nothing to go on
  - `unattributed.notRecorded`: from before attribution existed
  - `trackedConversions`: conversions linked to a consented visit. It isn't the numerator of the conversion rate, because one visit can bring several

See [analytics.md](analytics.md) for how attribution is recorded.

### Days that weren't counted

`gaps` lists the days of the period on which visits weren't counted at least part of the time, as `{ from, to }`. They are left out of comparisons and never shown as nought.

| A gap is                                                      | It isn't one                                                                     |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Analytics switched off for the deployment or the website      | Less than an hour                                                                |
| An earlier release running after a rollback                   | A server being replaced                                                          |
| A server that was down or asleep for more than an hour        | The script taken off the website: that can't be told from a day without visitors |
| A website that was archived, or had no verified domain        | A few addresses that sent too fast: a possible gap, below                        |
| Visits turned away: over the daily limit, or too many at once |                                                                                  |

For a whole workspace, a website that is switched off, archived or unverified is a gap only when none of the others was counted either: choose a website to see its own. Visits that were **turned away** are one for the whole workspace, whichever website lost them, and however short.

With a gap, `visits` and `rate` are `partial`, and nothing is compared with the period before. The attribution report has `gaps` too: a response sent then may have no source because of it.

`sharedVisitsFrom` is the first day on which all tabs of a browser count as one visit, when the period also has days from before. Visits before and after it aren't comparable.

`possibleGaps` lists days on which visits **may** be missing, in the same form: many messages were refused, from a few addresses only. That is usually a robot, and anybody could cause it, so it changes nothing else in the report. A day that is in `gaps` isn't repeated here. [How they are told apart](analytics.md#days-that-werent-counted).

All three are left out for dashboards from before them.

## Reporting time zone

- Stored on the workspace as `reportingTimeZone`. Missing means `Africa/Lagos` (`defaultReportingTimeZone`); no migration sets it.
- Any IANA name the platform's `Intl` accepts, or `UTC`. Bare offsets and abbreviations (`+01:00`, `GMT`) are refused. Platforms spell a few zones differently (`Asia/Kolkata`, `Asia/Calcutta`); both are accepted.
- A change applies to every report from then on, past periods included, because counts are worked out when read. It is audited as `workspace.time_zone_changed`, with the old and new names.

## Currency

The same settings hold the workspace's `currency` (`{ code, digits }`), used for campaign budgets. It starts as null and nothing assumes one. Leaving it out of a change keeps it. A change applies to campaigns without amounts; the others keep theirs. Audited as `workspace.currency_changed`.

## Indexes

Migration `0004-conversion-report-indexes` adds `{ orgId: 1, status: 1, occurredAt: 1 }` for workspace-wide reports. Reports of one website use the baseline's `{ orgId, websiteId, status, occurredAt }`. Rollups are not used; add them only if measured load needs them.
