# Analytics API

Website analytics: the tracking script businesses add to their sites, the ingest it sends to, and what the dashboard reads. It is on by default (`ANALYTICS`, owner decision 2026-12-26) and runs wherever `PUBLIC_ORIGIN` is set. When it can't run, or part of it is off, each website's Analytics panel says why (`problems`, below). Decisions behind it: `Nithly-analytics-decision-pack.md` (workspace root). Schemas are in `packages/contracts`.

## The tracking script

`GET /assets/analytics/v1.js` on the public host (cached for a day, `Cross-Origin-Resource-Policy: cross-origin`). Each website environment's ID is its tracking ID: public, not a secret.

```html
<script>
  window.nithly =
    window.nithly ||
    function () {
      (nithly.q = nithly.q || []).push(arguments);
    };
  nithly('init', '<tracking ID>');
</script>
<script async src="https://<PUBLIC_ORIGIN>/assets/analytics/v1.js"></script>
```

| Call                                              | Does                                                                                                                                                                                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nithly('init', id)`                              | Sets the tracking ID                                                                                                                                                                                                                  |
| `nithly('consent', 'granted' \| 'denied')`        | The business's consent tool, on every page and whenever the visitor changes their mind. Until `granted`, nothing is sent or stored. `denied` clears storage and the queue, stops, and asks the server to delete this browser's visits |
| `nithly('consent', { analytics: true \| false })` | The same, for consent tools with categories. Other keys (such as `marketing`) are ignored: marketing consent is captured on the form                                                                                                  |
| `nithly('page', path?)`                           | Counts a page view (automatic on load and on history changes)                                                                                                                                                                         |
| `nithly('spa', false)`                            | Turns off automatic counting on history changes                                                                                                                                                                                       |
| `nithly('session', callback?)`                    | The current visit's reference, or null without consent; for the business's own forms (API attribution)                                                                                                                                |

- **Never sent or stored:**
  - anything before consent
  - anything when Global Privacy Control is set, or in automated browsers
  - form values, page content, cookies, query strings (except the five `utm_*` tags), fragments
- **Stored on the visitor's device:** `localStorage['nithly:v1']`, a random visitor reference that expires 6 months after the last visit, and `sessionStorage['nithly:v1:s']` for the visit. A visit ends after 30 minutes without activity, or when new campaign tags arrive.
- **Sending:** batches of at most 20 events, sent with `sendBeacon` (or `fetch` with `keepalive`) as plain text. These are simple requests, so the forms host still never answers with CORS. The script stops itself after 50 batches per page load.
- **Embedded Nithly forms:** the script passes the visit reference into the form (`nithly:session`) and counts `form_view`.
- **Hosted form links:** links to that forms origin get `#nithly_s=<reference>`. A fragment never reaches a server.

## Ingest (public host, `@Public`)

| Method and path                                    | Body                                                            | Answer                           |
| -------------------------------------------------- | --------------------------------------------------------------- | -------------------------------- |
| `POST /api/v1/public/analytics/:trackingId/events` | `analyticsBatch` as plain text, at most `ANALYTICS_BATCH_BYTES` | Always `204`, with nothing in it |
| `POST /api/v1/public/analytics/:trackingId/forget` | `analyticsForget` (`{ v: 1, visitor }`)                         | Always `204`                     |

**Order of checks:**

1. Tracking ID: an archived website or an unknown ID stores nothing.
2. Origin: production takes the website's verified host names exactly, over HTTPS. Development also takes `localhost`, `*.localhost` and `127.0.0.1`. A local instance also allows HTTP and ports for verified hosts, as embeds do.
3. Per-client limit: 60 batches a minute, counted by a daily digest of the address.
4. Crawler user agents, dropped.
5. Schema, and at most `ANALYTICS_BATCH_EVENTS` events.
6. Normalisation (below).
7. The daily quota.
8. Page views stored, with resent event IDs skipped (unique per environment).
9. The session upserted.

Refusals are counted per reason (`origin`, `rate`, `quota`, `invalid`, `bot`, and `disabled` while the website's analytics is switched off) on the day's usage record. They're never logged with values.

**Normalisation, on the server whatever the script sent** (`src/modules/analytics/normalise.ts`):

- **Paths:** lower-cased, with no query or fragment. Segments that look like an email address, phone number, number or code become `:id`. At most 200 characters.
- **UTM tags:** lower-cased, limited to `a–z 0–9 _ . + -` and space, at most 100 characters. Email-like, phone-like and ID-like values are dropped.
- **Referrer:** host name only, without `www.`, and never the site itself.
- **Device:** `mobile`, `tablet` or `desktop`.
- **Never stored:** the IP address and the user agent.

**Channels**, by fixed rules in this order:

1. UTM tags present:
   - `utm_medium` of `cpc`, `ppc`, `paid`, `paidsocial`, `display` or `cpm`: **Paid**
   - `utm_medium` of `email`: **Email**
   - otherwise: **Campaign**
2. Referrer on the search list: **Search**.
3. Referrer on the social list (Facebook, Instagram, X, LinkedIn, TikTok, WhatsApp, YouTube, Pinterest, Snapchat, Threads): **Social**.
4. Any other referrer: **Referral**.
5. Neither: **Direct**.

UTM values are observed; channels from referrers are inferred.

## Attribution

A submission's attribution is resolved before the intake transaction, in at most 250 ms; any failure means none, and the submission is accepted as ever. Its snapshot `{ first, converting }` is stored on the submission and its conversion. It holds channels, tags, landing paths and referrer domains, with provenance (`observed` or `reported`) and basis (`session` or `context`), and never a visitor or session reference. Every new production conversion has one, empty when nothing is known. Older ones have none and report as "not recorded".

- **Converting:** the visit referenced, when it's in the same website environment and was active in the last 24 hours. Otherwise the arrival context, when `ANALYTICS_ARRIVAL_CONTEXT=on`.
- **First touch:** the visitor's earliest stored visit in that environment. Otherwise the converting touch.
- **Hosted page:** campaign tags and the referrer host are read when the page is shown and sealed in its signed attempt token (claim `c`). A visit reference arrives through the link's fragment.
- **Embedded form:** the embed script sends the business page's tags, path and referrer host to the form (`nithly:context`, only when arrival context is on). The tracking script sends the visit reference. Both arrive as hidden fields and count as reported.
- **API:** `attribution: { session?, context? }`; see [integrations.md](integrations.md). Anything invalid is ignored, never refused.

Attribution never creates, counts or removes a conversion.

## Dashboard

| Method and path                                           | Permission        | Answer                                                                                                                                                     |
| --------------------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /organizations/:orgId/websites/:websiteId/analytics` | `websites.read`   | `websiteAnalytics`                                                                                                                                         |
| `PUT /organizations/:orgId/websites/:websiteId/analytics` | `websites.update` | `{ enabled, arrivalContext }`: the website's own switches, audited as `website.analytics_changed`; 409 for an archived website. Answers `websiteAnalytics` |
| `GET /organizations/:orgId/reports/traffic`               | `reports.read`    | `trafficReport`; see [reports.md](reports.md)                                                                                                              |
| `GET /organizations/:orgId/reports/attribution`           | `reports.read`    | `attributionReport`; see [reports.md](reports.md)                                                                                                          |

`websiteAnalytics` also lists `problems`, each shown on the panel with what's wrong, what still works and the setting:

| Problem                       | Means                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `switched_off`                | `ANALYTICS=off`: the script isn't served and nothing is counted                                               |
| `website_analytics_off`       | An owner switched this website's analytics off: its events are refused (`disabled`)                           |
| `website_arrival_context_off` | An owner switched this website's arrival context off: hosted pages seal none and the resolver ignores context |
| `no_public_host`              | `PUBLIC_ORIGIN` isn't set, so there's nowhere to serve the script or receive events                           |
| `arrival_context_off`         | `ANALYTICS_ARRIVAL_CONTEXT=off`: submissions from visitors without consent have no source                     |
| `no_verified_domain`          | The website has no verified domain, so production events are refused                                          |
| `website_archived`            | The website is archived; its events aren't accepted                                                           |

`websiteAnalytics` holds, for each environment:

- the tracking ID
- `installed`: an accepted event in the last 7 days
- `lastEventAt`
- today's use (UTC) against its limit, and refusals by reason
- the last 20 events: time, kind, path and channel, with no identifiers

## Website switches

Each website has two switches its owners change on the website page: **Count visits on this website** (`enabled`) and **Record campaign links without analytics consent** (`arrivalContext`). Both are on unless switched off. The deployment's `ANALYTICS` and `ANALYTICS_ARRIVAL_CONTEXT` are kill switches above them: a website can't turn on what the deployment has switched off.

## Storage and retention

| Collection             | Holds                                                                                 | Expires (TTL index)                                                              |
| ---------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `analytics_sessions`   | One visit: references, landing path, referrer host, channel, tags, device, page count | The workspace's visit retention after last seen (default 13 months; 30–760 days) |
| `analytics_page_views` | One event: references, path, kind, time                                               | The workspace's page view retention (default 90 days; 1–396)                     |
| `analytics_usage`      | One environment's day: accepted and refused counts                                    | 35 days                                                                          |

Retention is set per workspace in Privacy settings (`PUT /organizations/:orgId/privacy/analytics-retention`) and applies to what is received afterwards. Withdrawal deletes the browser's sessions and page views in that environment. Visitor references can't be searched in the personal-data tools: nobody can prove a random reference is theirs.

## Limits

| Kind       | Where                                                                                                                                                                                           | Default         |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| Security   | Code: batches per client per minute; withdrawals per client per hour                                                                                                                            | 60; 10          |
| Protection | `ANALYTICS_BATCH_EVENTS`, `ANALYTICS_BATCH_BYTES`                                                                                                                                               | 20; 8,192       |
| Quota      | `ANALYTICS_DAILY_EVENTS`, `ANALYTICS_DAILY_EVENTS_DEVELOPMENT`, and a workspace's `analyticsDailyEvents` override set by `support:analytics-limit` ([runbook](../runbooks/analytics-limits.md)) | 100,000; 10,000 |

Over the quota, events are dropped until the next UTC day. Form submissions never pass through ingest, so analytics can't affect leads.
