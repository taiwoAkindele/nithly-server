# Analytics API

Website analytics: the tracking script businesses add to their sites, the ingest it sends to, and what the dashboard reads. It is **off** unless the deployment sets `VISIT_ANALYTICS=on` (owner decision 2027-01-01: no customers before Releases B and C are validated), and it needs `PUBLIC_ORIGIN`. When it can't run, or part of it is off, each website's Analytics panel says why (`problems`, below). Decisions behind it: `Nithly-analytics-decision-pack.md` (workspace root). Schemas are in `packages/contracts`.

## The tracking script

`GET /assets/analytics/v1.js` on the public host (cached for a day, `Cross-Origin-Resource-Policy: cross-origin`). Each website environment's ID is its tracking ID: public, not a secret. The website's Analytics panel gives each environment's snippet, ready to paste: one tag, with no inline code, so it works under a strict Content Security Policy.

```html
<script
  async
  src="https://<PUBLIC_ORIGIN>/assets/analytics/v1.js"
  data-tracking-id="<tracking ID>"
></script>
```

The script reads the ID from its own tag (`document.currentScript`, or the tag with `data-tracking-id` and this address, for tag managers). The older queue snippet, `nithly('init', id)` in an inline script, still works; the first valid ID wins.

### Installing

- **Any HTML website:** paste the snippet into the `<head>` of every page.
- **Single-page apps:** paste it once. Page changes through `history.pushState`, `replaceState` and back or forward are counted automatically, never twice in a row for the same path. To count by hand, call `nithly('spa', false)` once and `nithly('page', path)` after each change.
- **Google Tag Manager:** a Custom HTML tag holding the snippet, fired on All Pages. Send consent from the consent tool's own tag or trigger (below).
- **Consent tools:** call `nithly('consent', …)` with the visitor's decision on every page load and whenever it changes. If your code can run before the script has loaded, add the queue line first, in your own script:

  ```js
  window.nithly =
    window.nithly ||
    function () {
      (nithly.q = nithly.q || []).push(arguments);
    };
  ```

- **Content Security Policy:** allow the forms host in `script-src` and `connect-src`. Nothing else is needed.
- **Your own forms (API):** ask for a visit reference every time the form is sent, and pass it on at once as `attribution.session` ([example](integrations.md#attribution-optional)).
- **The business's consent tool decides.** Nithly never grants consent: only `nithly('consent', …)` starts collection, and the business asks the question, keeps the answer and can change it. Call it on every page with what the tool holds **now**. A page that passes on an old `granted` after the visitor refused elsewhere starts a new visit, because Nithly takes the business's word. `forget` also ends collection until the next `granted`, so a tool that goes on saying `granted` starts anew: change its answer too if that isn't wanted.
- **One snippet per website.** Use it from the deployment that issued the website key, including on an isolated staging deployment. The former test snippet collects nothing; it still accepts deletion requests until its visits expire.

| Call                                              | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nithly('init', id)`                              | Sets the tracking ID, for the queue snippet. The tag's `data-tracking-id` does this otherwise. The first valid ID wins                                                                                                                                                                                                                                                                                                                                                                                |
| `nithly('consent', 'granted' \| 'denied')`        | The business's consent tool, on every page and whenever the visitor changes their mind. Until `granted`, nothing is sent or stored. `denied` stops collection in every tab, clears storage, the queues and the arrival note, and ends the visit on the server. It deletes nothing                                                                                                                                                                                                                     |
| `nithly('consent', { analytics: true \| false })` | The same, for consent tools with categories. Other keys (such as `marketing`) are ignored: marketing consent is captured on the form                                                                                                                                                                                                                                                                                                                                                                  |
| `nithly('page', path?)`                           | Counts a page view (automatic on load and on history changes). What follows a `?` or `#` in `path` is cut off in the browser; if nothing is left, the page's own path is used                                                                                                                                                                                                                                                                                                                         |
| `nithly('spa', false)`                            | Turns off automatic counting on history changes                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `nithly('session', callback?)`                    | A reference to the current visit, or null without consent; for the business's own forms (API attribution). It is made at that moment, **works once, for two minutes**, and is another one each time. With a callback (recommended) the answer comes after about 50 ms, once consent was read again; without one it is returned at once. Ask when the form is sent. When the script is blocked the callback never comes, so wait at most 0.4 seconds ([example](integrations.md#attribution-optional)) |
| `nithly('forget')`                                | Deletes this browser's past visits to this website, before or after the visitor withdrew, then does what `denied` does. For a "delete my analytics data" choice the business offers; nothing else is needed. It is sent again, on later pages too, until the server confirms it                                                                                                                                                                                                                       |

- **Never sent or stored:**
  - anything before consent
  - anything when Global Privacy Control is set, or in automated browsers
  - form values, page content, cookies, query strings (except the five `utm_*` tags), fragments
- **Held in page memory only, before consent:** how the visitor arrived on this page (landing path, outside referrer host, campaign tags). If consent comes later on the same page, including after single-page navigation, the visit starts from it. It's never stored or sent before consent, so a visitor who moves to another page load before consenting loses it.
- **Stored on the visitor's device, after consent:** one record per website in `localStorage['nithly:v2:<tracking ID>']`: a random visitor reference that expires 6 months after the last visit, the visit, how it arrived, and the deletion key. **The record is the consent**: each tab reads it before every event, message and form, and stops when it is gone.
- **One visit for all tabs.** It ends after 30 minutes without activity in any of them, or when a link with other campaign tags is opened. Closing the browser doesn't end it. `www.example.com` and `example.com` are separate, because browsers keep their storage apart.
- **Without storage** (blocked, or a private mode that keeps nothing) each page is a visit of its own, withdrawal works in that tab, and forms have no source.
- **Deletion credentials (restricted, not tracking identifiers):** each visitor also gets a random 256-bit deletion key, made only after consent. It leaves the browser in two kinds of message only: the **registration** of a visit (`deletionKey`, [below](#registering-a-visit)) and a deletion. The server keeps nothing of a visitor without one. Withdrawal moves it to `localStorage['nithly:v1:d']` (at most 10, each dropped 760 days after its visitor was last seen, the longest visits can be kept), where only `nithly('forget')` uses it. It stays there until the server confirms the deletion. It can't identify a visitor, restore a visit or link one visitor to another: it is never a visitor or visit reference, and a browser that consents again is a new visitor with a new key.
- **Withdrawals not confirmed yet:** `localStorage['nithly:v2:<tracking ID>:w']`, only the references of the visits to end, until the server confirms. Nothing is collected meanwhile.
- **Sending:** the first event of a visit at once, as its registration; the rest, once that is confirmed, in batches of at most 20, with `sendBeacon` (or `fetch` with `keepalive`) as plain text. These are simple requests, without a preflight. Every message says how the visit arrived, so losing the first doesn't lose that. The script stops itself after 50 batches per page load.
- **Without a connection:** what waits is tried again and counted once, at its own time, for up to 20 hours ([below](#without-a-connection)).
- **Embedded Nithly forms** ask the page as they are sent (`nithly:form-sending`). The script reads the consent held at that moment, reads it again 50 ms later, and answers with a one-time reference (`nithly:session`), or with nothing. The second look is for browsers that run tabs in separate processes, where a withdrawal in another tab can show a few milliseconds late. A page that hasn't answered within 0.4 seconds counts as nothing, and the form goes on.
- **Links to a form's own page** are left as they are. That page is on another address and can't read whether the visitor still agrees.
- **While analytics is off** the same address serves a script that collects nothing, and still withdraws and deletes.

## Ingest (public host, `@Public`)

| Method and path                                      | Body                                                                        | Answer                                                                                                              |
| ---------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/public/analytics/:trackingId/events`   | `analyticsBatch` (version 2) as plain text, at most `ANALYTICS_BATCH_BYTES` | Always an empty `204`; `404` while analytics is off. The website may read it only when it registered a deletion key |
| `POST /api/v1/public/analytics/:trackingId/withdraw` | `analyticsWithdrawal` (`{ v: 2, sessions }`, 1–20 visit references)         | `204` once the visits are closed                                                                                    |
| `POST /api/v1/public/analytics/:trackingId/forget`   | `analyticsForget` (`{ v: 1 or 2, keys }`, 1–10 deletion keys)               | `204` once the deletion is recorded and done                                                                        |

`withdraw` and `forget` work whether analytics is on or off, and use up no quota. Only the verified website they came from may read the answer (`Access-Control-Allow-Origin`). Anything but 204 means "ask again": `429` (60 withdrawals a minute, 30 deletions an hour, for each website and address) and `503` (the safety ledger is away) come with `Retry-After`. They work for an archived website too, and for a domain the website has given up: archiving ends collection, not a visitor's right to withdraw or delete. From any other origin both do nothing and answer 204, unreadable. An unknown, used or foreign reference or key does nothing and is confirmed like any other.

**Version 1 messages,** from a script a browser kept (for at most a day), are ignored. Their deletion requests are honoured.

**Order of checks:**

1. Tracking ID: for an archived website or an unknown ID no event is stored.
2. Origin: the website's verified host names exactly, over HTTPS. A local instance also allows HTTP and ports for verified hosts, as embeds do.
3. Per-client limits, counted by a daily digest of the address: 120 messages a minute for one website, and 600 for all websites together. They count **messages**, whatever number of events each holds.
4. Crawler user agents, dropped.
5. Schema, and at most `ANALYTICS_BATCH_EVENTS` events.
6. Age: a message made more than 20 hours ago, by the device's clock (`at`, which isn't stored), is refused as `invalid`. So is one made that far in the future.
7. The visitor's deletion key: registered now or before. Beside anything but a visit's first event alone it is refused already in step 5, as `invalid`. Without one nothing is kept, because nobody could have it deleted.
8. Closed visits: nothing is added to a visit whose visitor withdrew, or to a visitor who asked for deletion. A withdrawn visit that is still stored says so itself, for as long as it is kept.
9. Normalisation (below).
10. The daily limit, which counts **events**. The check and the count are one step in the database, so messages that arrive together, at any number of servers, never store more than the limit. A message that doesn’t fit is refused whole.
11. The deletion key kept, page views stored with resent event IDs skipped (unique per environment), and the session upserted.
12. Closed visits again: what this message stored while the visitor was withdrawing or deleting is taken back.

**Why a message can't outlive a closed visit.** Closed visits are remembered for 48 hours. A device's clock may be wrong by up to 20 hours, and a message may be held for up to 20 more: the latest that one is taken is 40 hours after it was made, in time to be recognised. Replaying a captured message adds nothing within those hours (its event IDs are known, or its visit is closed), and is refused after them. No list of old messages is kept. **Remaining:** someone who can rewrite a captured message's date. They would hold the visit's own reference, from the visitor's device, and could add only page views.

### Registering a visit

A visit is registered by its first event with the visitor's deletion key, and nothing else in the message. Nobody could have a visit deleted whose key the server doesn't have, so nothing is kept before.

- **Retries.** Until the server confirms, the browser sends the same message again after 5 seconds, 20 seconds, 80 seconds and 30 minutes: five times at most for a visit, in all tabs and on all pages together. A form, a later page, or a connection that is back can bring the next one forward, never add one. How soon depends on how many were made, so that nothing uses up all of them in a moment: a form or a page after 2 seconds, 2 seconds, 15 seconds and 5 minutes; the browser's word that it is online again after 2, 2, 5 and 15 seconds.
- **Idempotent.** The event keeps its ID and the key its digest, so a repeated registration changes no number, and uses the day's allowance once.
- **Later events wait,** and never carry the key. They follow once it is confirmed. If the page closes first, or the five attempts are used up, they are sent without it: the server keeps them if it knows the visitor, and otherwise drops them.
- **Withdrawal and `forget`** clear the registration that waits, its first event and the queue at once, in every tab. One that is on its way is refused or taken back: the visit, the visitor and the key are marked as closed.
- **Forms don't depend on it.** A response sent in a visit that was never registered is stored as usual, with no source.
- **What waits** is in the visit's record in `localStorage`, made after consent: the first page's path and time. It is removed when the server confirms.

**Order and time.** All tabs of a visit share one counter (`n`), and it decides the order, not the clock. Messages say how long ago things happened (`sent` − `t`), so neither delays nor a wrong date on the device matter. An impossible time isn't guessed at: the event gets its arrival time and `unsure`, as do all from a device whose clock was changed or that slept. Two tabs that took one number at the same instant have an unknown order, and so do two visits of one browser less than 10 seconds apart.

Refusals are counted per reason (`origin`, `rate`, `quota`, `invalid`, `bot`, and `disabled` while the website's analytics is switched off) on the day's usage record. They're never logged with values.

**Normalisation, on the server whatever the script sent** (`src/modules/analytics/normalise.ts` and `path-rules.ts`):

- **Page addresses:** [below](#page-addresses). They keep their letter case.
- **UTM tags:** lower-cased, limited to letters and digits of any language, `_ . + -` and space, at most 100 characters. Equivalent characters become the same (Unicode NFKC), so `Ọjà Ọdún` is one name however it was typed. Values that look like an email address, a phone number, a UUID or a tracking code are dropped. A name of 20 or more characters with digits, such as `december-sale-2026-lagos`, is judged part by part: words, years and dates are kept, and random-looking letters and digits are not. Until 29 December 2026 such names were dropped whole and accented letters were removed; what was lost then can't be recovered.
- **Referrer:** host name only, without `www.`, and never the site itself.
- **Device:** `mobile`, `tablet` or `desktop`.
- **Never stored:** the IP address and the user agent.

### Without a connection

The script has to know whether a message arrived. Every answer to the script's messages at `/events` therefore carries `Cross-Origin-Resource-Policy: cross-origin`, whatever the outcome. Without it, browsers report every message sent this way as failed, and the script would send it again. The page still can't read the answer: it can't tell an accepted message from a refused one.

Browsers say whether they are online, but only roughly. Often there is a network and nothing gets through, for example when the data bundle is used up. Now and then a browser says it is offline and isn't. So that word saves attempts and decides nothing else:

| The browser says                     | The script                                                                                                                                                                                                                                                                             |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Offline**                          | Makes the first attempt at registering all the same, and one more if a form is sent. If one is answered, the browser is wrong, and that page no longer listens to it. Otherwise the other attempts are kept. It looks again every minute, and at once when the browser says it is back |
| **Online, and nothing gets through** | Goes on with the attempts above. Later events are sent one message at a time and put back if it failed: after 5, 20, 80 and then every 320 seconds                                                                                                                                     |
| **Online again**                     | Registers the visit, then sends what waited, in order                                                                                                                                                                                                                                  |

**Bounds:** five attempts for a visit, 50 messages for a page, 200 waiting events in a page (the oldest go first), and 20 hours, after which the script drops what waited. The server's own bounds are for any sender: it refuses a message _made_ more than 20 hours ago, and dates no event more than 24 hours back. An event that claims to be older gets its arrival time and `unsure`.

**Counted once.** An event keeps its reference however often it is sent, so a message that arrived without the browser hearing of it changes nothing when it comes again. Late events get the time at which they happened, so a day's numbers can still grow for up to 20 hours.

**The day's limit** is that of the day on which a late message arrives, whatever day its events get. If that day is full, the visit is refused and not confirmed, and the day it _arrived_ is named as missing visits, not the day it happened. The same goes for a repetition that arrives at the limit: it is counted as refused, though nothing is missing.

**Arrived isn't accepted.** Only a registration's answer can be read, and only it registers a visit. Of later events the script knows at most that the server got them. Refused ones (the limit, too fast, a server error) aren't sent again.

**A form sent before its late visit is registered** has no source, and never gets one: a source is found once, as the response is accepted. The visit then counts as one without a response, so the conversion rate is slightly low. Forms sent after it is registered have their source.

**A visit that is over.** After 30 quiet minutes the next page begins another visit. If the one before was never registered, its first event follows once the new one is, without the key.

**When a page or the browser is closed before the connection is back:**

| What                                                                     | Becomes                                                                                                                                                                                                    |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The visit and its first page                                             | They wait on the device. They are sent when the visitor opens a page of the website within 20 hours and the business's consent tool says again that they agree. Within 30 minutes the visit simply goes on |
| The later pages of that visit, also of one that was registered           | Lost. They are in the page's memory only: a list of the pages somebody looked at isn't written to their device                                                                                             |
| A visitor who never returns, returns later, or clears the browser's data | The visit isn't counted, and nobody is told. An old record holds nothing that is sent, and is replaced at the next visit                                                                                   |
| A withdrawal or a deletion made offline                                  | It waits on the device and is sent when the visitor returns, as before                                                                                                                                     |

**Withdrawal comes first.** Every message reads the consent again just before it is made. Withdrawal, in any tab, drops all that waits, and no connection that comes back finds anything to send. The visit before, if it was waiting too, is named to the server as well.

### Page addresses

One function cleans every page address before anything is stored: page views, a visit's first page, the page kept with a response, and the pages added to campaigns. In this order:

| Step                                                                                                                                                                       | Example                          | Kept as                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ---------------------- |
| What comes after `?`, `#` or `;` goes, also when those are encoded                                                                                                         | `/offers?email=…`                | `/offers`              |
| Everything after a word that lets somebody in goes: reset, verify, confirm, invite, token, activate, unsubscribe and their kin, alone or in a name of up to three words    | `/reset-password/ab/cd`          | `/reset-password/:id`  |
| The part after a word that usually comes before a person or their things goes: customer, client, user, member, patient, student, order, invoice, booking, account, profile | `/customers/ada-obi/notes`       | `/customers/:id/notes` |
| Emails, phone numbers, codes and numbers go wherever they stand, except years from 2000 to 2099                                                                            | `/2026/01/15/news`               | `/2026/:id/:id/news`   |
| What can't be read goes, and all that comes after it                                                                                                                       | `/a/%FF/ada`                     | `/a/:id`               |
| What comes after one of the website's own rules goes                                                                                                                       | rule `/staff`: `/staff/ada/2026` | `/staff/:id`           |

- **Whole parts count.** A rule or word `/staff` says nothing about `/staff-news`. It matches however it is typed: in other letters, encoded (also more than once), or in full-width characters.
- **Names of pages stay,** in any language, in the letters they were sent in, at most 200 characters.
- **Cleaning a clean address changes nothing.**
- **What it can't know:** a name in an unusual place, such as `/ada-obi`. Owners hide those with a rule of their own.
- **The visit counts either way.** Only its address is shortened.

**What the script sends.** Automatic page views send `location.pathname`: no query, no fragment. A page that calls `nithly('page', path)` has both cut off in its own text, too. The server drops them once more, for scripts that a browser still has from before.

**The website's own rules** are on the website page, closed by default: up to 20, each the beginning of an address. They apply from then on. Earlier addresses are cleaned by support: [runbook](../runbooks/analytics-paths.md).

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

A submission's attribution is resolved before the intake transaction, in at most 250 ms; any failure means none, and the submission is accepted as ever. Its snapshot `{ first, converting }` is stored on the submission and its conversion. It holds channels, tags, landing paths and referrer domains, with provenance (`observed` or `reported`) and basis (`session`; `context` only on ones from before 31 December 2026), and never a visitor or session reference. Which visit the response was sent in is kept apart, in `visit_outcomes` ([below](#whether-a-visit-converted)). Every new production conversion has one, empty when nothing is known. Older ones have none and report as "not recorded".

- **Consent at that moment.** A response is tied to a visit only through a reference made as it was sent, after the browser's consent was read: 22 characters that say which visit, when, and which one. It works once, for two minutes (and up to one minute ahead, for clocks that differ).
- **Checked again in the transaction** that stores the response: a visit that was withdrawn or deleted meanwhile, or a reference used already, gives no source. So a withdrawal is either before a response or after it.
- **Converting:** the visit referenced, when it's in the same website environment and was active in the last 24 hours.
- **First touch:** the visitor's earliest stored visit in that environment. Otherwise the converting touch.
- **Hosted page:** never, whatever it sends. It can't read whether the visitor still agrees.
- **Embedded form:** the page answers the form as it is sent (above).
- **API:** `attribution: { session }`; see [integrations.md](integrations.md). Anything invalid is ignored, never refused.
- **No source:** without a visit the visitor agreed to, whatever else is known about how they came: `context` from an integration, or from an earlier embed script or page still open, is accepted and ignored. The conversion counts as "no source", never as direct. "Direct" is only a recorded visit that arrived with neither.
- **A failing visit never stops a response.** Linking the two is tried twice, and for up to 3 seconds while other responses change the same visit. Then the response is stored without a source, and the log says `attribution_failed`.

Attribution never creates, counts or removes a conversion.

### Whether a visit converted

A visit keeps `acceptedResponses`, and `converted` is whether that is above nought. So that a spam review days later can correct it, `visit_outcomes` holds one record per response sent in a visit: the response, the visit, whether it counts now, and when it expires. Nothing else is in it.

- **One transaction.** The response, its conversion, the record and the visit change together. Retries and repeated or simultaneous reviews move the number once.
- **No key involved.** The record holds plain references, so changing `FORMS_SECRET` or any other secret loses nothing.
- **It goes** when the response is deleted (the visit keeps its number, as the conversion stays counted), when the visitor deletes their analytics, and when the visit expires.
- **No API, export or log carries it.** What it means for privacy: [../privacy-operations.md](../privacy-operations.md).
- **Servers from before it** neither write nor read it. Every hour `conversions.visits` carries over reviews they made. A response they took stays unlinked, and the rate is only given from after it ([jobs](../runbooks/jobs.md)).

## Dashboard

| Method and path                                                        | Permission        | Answer                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /organizations/:orgId/websites/:websiteId/analytics`              | `websites.read`   | `websiteAnalytics`                                                                                                                                                                                                                                                                                                                                                                                                 |
| `PUT /organizations/:orgId/websites/:websiteId/analytics`              | `websites.update` | `{ enabled, arrivalContext }`: the website's own switch (`arrivalContext` is retired, and without effect), audited as `website.analytics_changed`; 409 for an archived website. Answers `websiteAnalytics`                                                                                                                                                                                                         |
| `PUT /organizations/:orgId/websites/:websiteId/analytics/hidden-paths` | `websites.update` | `{ action, path }` with `check`, `add` or `remove`. `check` changes nothing. Answers the rule as it is kept, all rules, which of the last 20 events’ pages it would hide, and which campaigns’ pages (only for who may see campaigns). Repeating one is the same. 422 for `/`, something that isn’t a path, or a 21st; 409 for an archived website. Audited as `website.hidden_paths_changed`, without the address |
| `GET /organizations/:orgId/reports/traffic`                            | `reports.read`    | `trafficReport`; see [reports.md](reports.md)                                                                                                                                                                                                                                                                                                                                                                      |
| `GET /organizations/:orgId/reports/attribution`                        | `reports.read`    | `attributionReport`; see [reports.md](reports.md)                                                                                                                                                                                                                                                                                                                                                                  |

`websiteAnalytics` also lists `problems`. With `switched_off` or `no_public_host` the dashboard leaves the whole panel out, because a business can't change either. The panel shows the others with what still works:

| Problem                 | Means                                                                               |
| ----------------------- | ----------------------------------------------------------------------------------- |
| `switched_off`          | `VISIT_ANALYTICS` isn't `on`: nothing is counted                                    |
| `website_analytics_off` | An owner switched this website's analytics off: its events are refused (`disabled`) |
| `no_public_host`        | `PUBLIC_ORIGIN` isn't set, so there's nowhere to serve the script or receive events |
| `no_verified_domain`    | The website has no verified domain, so production events are refused                |
| `website_archived`      | The website is archived; its events aren't accepted. Withdrawals and deletions are  |

`websiteAnalytics` holds, for each environment:

- the tracking ID
- `installed`: an accepted event in the last 7 days
- `lastEventAt`
- today's use (UTC) against its limit, in events, and when the count starts again (`resetsAt`)
- refusals by reason: messages, except `quota`, which counts events
- `missedDays`: the days of the last 30 on which some visits weren't taken in
- `doubtedDays`: those on which some may not have been ([possible gaps](#days-that-werent-counted))
- the last 20 events: time, kind, path and channel, with no identifiers

## Website switch

Each website has one switch its owners change on the website page: **Count visits on this website** (`enabled`), on unless switched off. The deployment's `VISIT_ANALYTICS` is a kill switch above it: a website can't turn on what the deployment has switched off. It is stored as `visitAnalytics`; the former field, which earlier releases read, stays off so that they collect nothing after a rollback ([deployment.md](../deployment.md)).

## Days that weren't counted

A day without visits and a day on which nobody was counting look the same in the database. So reports say which days weren't counted (`gaps`, and `counted: false` in a series), and from which day the method changed (`sharedVisitsFrom`): [reports.md](reports.md#days-that-werent-counted). It is worked out from:

- **the deployment** (`analytics_counting`, one document): a server with analytics on notes every 5 minutes that it is counting. After more than 15 minutes of silence a new period begins. Analytics off, an earlier release and a server that is down all say nothing, and that is the gap;
- **the website**: switched off (`visitPauses`, its last 100), archived, or without a verified domain;
- **what was turned away** (`missedFrom` and `missedTo` on the day's usage record): from the first to the last event over the daily limit, and minutes in which a website lost 50 messages or more because the server was busy. Some visits of that time were counted and some not. That record is kept for 760 days, as long as visits can be, so reports about last year still know.

**Possible gaps** (`doubtedFrom` and `doubtedTo`, `possibleGaps` in reports) are kept apart from these. Anybody can send messages from one address, so that alone must never make a business's numbers incomplete:

| What happened                                                                                                            | Then it is                                   |
| ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| The daily limit was reached                                                                                              | A gap: what comes after it is surely missing |
| 50 messages in a minute left out because the server was busy, from 10 different addresses or more (5 count for each)     | A gap                                        |
| The same, from fewer addresses                                                                                           | A possible gap                               |
| Messages that came too fast from an address: 50 in a day or more, and at least 5% of the events that the website took in | A possible gap                               |
| Fewer than those                                                                                                         | Neither. They are counted under `usage`      |

For IPv6, addresses of one network (/64) count as one. A possible gap is a sentence beside the numbers. It changes no availability, rate, comparison or cost. If everybody is refused, the proxy setting is wrong, and the health check says `refused`.

## Storage and retention

| Collection                | Holds                                                                                                                                                  | Expires (TTL index)                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `analytics_sessions`      | One visit: digests of its references, landing path, referrer host, channel, tags, device, page count, when it was withdrawn                            | The workspace's visit retention after last seen (default 13 months; 30–760 days) |
| `analytics_page_views`    | One event: digests of its references, path, kind, its number in the visit, time                                                                        | The workspace's page view retention (default 90 days; 1–396)                     |
| `analytics_closed_visits` | The digest of a visit, visitor or deletion key that nothing may be added to                                                                            | 48 hours                                                                         |
| `analytics_counting`      | When this deployment was counting visits: periods, and nothing about a business or visitor                                                             | None; one document, the last 400 periods                                         |
| `analytics_usage`         | One environment's day: accepted and refused counts, and from when to when visits were turned away                                                      | 35 days; 760 for a day on which visits were turned away                          |
| `analytics_deletion_keys` | One visitor's deletion credential: its SHA-256 digest only, with the digest of the visitor reference, the environment, and when deletion was asked for | With the visitor's latest visit (kept in step on every batch); removed when used |

Retention is set per workspace in Privacy settings (`PUT /organizations/:orgId/privacy/analytics-retention`) and applies to what is received afterwards. Withdrawal deletes nothing. `nithly('forget')` sends the browser's deletion keys. For each one that matches a digest in that environment the server notes the request, writes it to the safety ledger (the digest of the key and nothing about the visitor), deletes that visitor's sessions and page views, then the credentials, and only then confirms. If the ledger is away it answers 503, and a server finishes the deletion by itself once it is back. After a restore it is repeated ([runbooks/recovery.md](../runbooks/recovery.md)). A key from another environment, a guessed key or a visitor reference deletes nothing. Responses, conversions with their attribution snapshots (which hold no reference) and daily counts stay, so reports keep their totals. Otherwise visits expire under retention. Visitor references can't be searched in the personal-data tools: nobody can prove a random reference is theirs.

## Limits

| Kind        | Where                                                                                                                                   | Default          |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Security    | Code: messages per minute for one address and website, and for one address; withdrawals per minute and deletion requests per hour       | 120, 600; 60; 30 |
| Protection  | `ANALYTICS_BATCH_EVENTS`, `ANALYTICS_BATCH_BYTES`                                                                                       | 20; 8,192        |
| Daily limit | `ANALYTICS_DAILY_EVENTS`; a workspace’s or website’s own, set by `support:analytics-limit` ([runbook](../runbooks/analytics-limits.md)) | 10,000 events    |

**Which daily limit applies:** the website's own, else its workspace's, else the default. It is always one website's, never shared: with a workspace's 300, each of its websites may send 300. A website's own number wins also when it is lower.

Over it, events are dropped until the next UTC day, the website page and the reports say so, and the log says `analytics_limit_reached` once that day, with the workspace's and website's IDs.

**At once:** a server stores 10 messages at a time, and 6 of one website. The rest of a sudden crowd is left out. Form submissions never pass through ingest, so analytics can't affect leads.

**Watching:** `GET /api/v1/health/analytics` ([deployment.md](../deployment.md#health)).
