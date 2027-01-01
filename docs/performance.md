# Capacity of contacts, campaigns, automation, analytics and background jobs

Measured on 29 December 2026 with `test/capacity.mjs`: the server and a one-node MongoDB 8 replica set, both on one Windows development machine, the database in memory under Docker Desktop. **These are not production figures.** A managed database adds network time and durable writes. Run the script again against a staging-sized database of its own before relying on a number.

## The list, with 100,000 contacts in one workspace

Whole requests, 20 of each, in milliseconds.

| Request                                          | Median | 95th percentile |
| ------------------------------------------------ | ------ | --------------- |
| First page, or sorted by name                    | 33     | 41              |
| Page 500                                         | 36     | 541             |
| Search: one common word                          | 35     | 57              |
| Search: two words                                | 138    | 168             |
| Search: an exact email or a phone number         | 20     | 26              |
| Filter: status and owner                         | 75     | 104             |
| Filter: tag                                      | 19     | 26              |
| Filter: a campaign or preference few people have | 454    | 1,726           |

The slowest are filters no index covers and few contacts match, because the server then reads the whole workspace. Every query stops after 10 seconds. If a workspace passes about 250,000 contacts and uses those filters often, add an index for them.

Searches name the index they use. Without that, MongoDB tried every candidate for each new search and two words took 1,250 ms.

## The queue

1,000 responses waiting at once, half from new people, in one process.

| `JOB_CONCURRENCY` | Contacts a second |
| ----------------- | ----------------- |
| 1                 | 13                |
| 4 (the default)   | 50–53             |
| 8                 | 68                |
| 16                | 68                |

At the default, one process keeps up with about 180,000 responses an hour, and a burst of 3,000 cleared in 57 seconds. Responses are stored before any of this, so a backlog delays contacts and team emails, never responses. For comparison, one website key may send 300 responses in 10 minutes, half a response a second. The existing MongoDB queue is enough; nothing measured calls for another service.

Not measured: several processes together, and contacts competing with live form traffic.

## Imports

43–45 rows a second, so a full file of 10,000 rows takes about 4 minutes. It runs in the background, shows its progress, uses one of the process's job slots, and resumes where it stopped.

## Running it

```sh
pnpm build
MONGODB_URI='mongodb://127.0.0.1:27017/?replicaSet=...' node test/capacity.mjs
```

It takes about two minutes, accepts only a MongoDB on this machine, and works in a database of its own that it removes. `CAPACITY_CONTACTS`, `CAPACITY_RESPONSES`, `CAPACITY_IMPORT` and `JOB_CONCURRENCY` change the size.

## Campaigns

Measured on 30 December 2026 with `test/campaign-capacity.mjs`, on the same machine: one workspace with 1,000 campaigns, 300,000 visits, 100,000 conversions and 100,000 contacts, beside four other workspaces with half as much again under the same campaign names. A quarter of everything belongs to one busy campaign. 20 requests each (fewer for the slowest), in milliseconds.

| Request                                         | Median | 95th percentile |
| ----------------------------------------------- | ------ | --------------- |
| Campaign list, with the busy one on it          | 662    | 833             |
| Campaign list, other pages                      | 86     | 100             |
| Busy campaign, last 30 days, with the 30 before | 176    | 248             |
| Busy campaign, everything recorded              | 1,476  | 1,630           |
| Ordinary campaign, everything recorded          | 52     | 57              |
| The busy campaign's contacts, last 30 days      | 124    | 173             |
| The busy campaign's contacts, ever              | 608    | 768             |
| Reports: a year of traffic                      | 5,110  | 5,448           |
| Reports: a year of the busy campaign's traffic  | 1,448  | 1,528           |
| Export of all 1,000 campaigns                   | 2,777  | 2,777           |
| Sending a form, with the campaign indexes       | 79     | 100             |
| Sending a form, without them                    | 80     | 98              |

- With 1,000,000 visits, measured earlier the same day before comparisons were added, the first list page took 1,535 ms and the busy campaign's whole history 3,498.
- **Sending a form is no slower** for the indexes campaigns added.
- Comparing with the period before roughly doubles a period's counting. Shorter periods stay quick.
- **A year of traffic is the slowest page.** It reads each visit, as it did before campaigns, and took about the same time in the previous version. Counting stops after 15 seconds with an error that asks for a shorter period. If it grows evenly, this machine would reach that near 850,000 visits in the period; that size wasn't measured.
- If a real workspace passes about 250,000 visits a year, daily totals would be the next step.

### Many people at once

`test/campaign-contention.mjs`: 240 responses on one form, 12 at once, in 50 visits, with 300 spam reviews (each response reviewed by two people at the same moment), contacts being made behind them, and the campaign's page open throughout.

| Milliseconds        | This version: median, 95th | The version before |
| ------------------- | -------------------------- | ------------------ |
| Sending a response  | 450, 6,469                 | 502, 5,553         |
| A spam review       | 159, 606                   | 130, 462           |
| The campaign's page | 97, 140                    | 83, 118            |

- **Every number was right at the end**: each visit's count matched its accepted responses, and the rate matched both.
- About 7 responses a second on one form is already past what one process on this machine handles smoothly: a few wait seconds. That isn't new, and none failed. Measure it again on real hosting before a campaign that expects more.
- Catching up on reviews from an older server: about 60 a second.

```sh
MONGODB_URI='mongodb://127.0.0.1:27017/?replicaSet=...' node test/campaign-capacity.mjs
MONGODB_URI='mongodb://127.0.0.1:27017/?replicaSet=...' node test/campaign-contention.mjs
```

The first takes three to four minutes, mostly making the records, and the second under one. Run them one at a time. `CAPACITY_VISITS`, `CAPACITY_CONVERSIONS`, `CAPACITY_CAMPAIGNS`, `CAPACITY_NEIGHBOURS`, `CONTENTION_RESPONSES` and `CONTENTION_AT_ONCE` change the size.

## Automation

Measured on 30 December 2026 with `test/automation-capacity.mjs`, on the same machine. Milliseconds, 20 requests each; sending a form, 60.

| Request, with 100,000 runs in one workspace | Median | 95th percentile |
| ------------------------------------------- | ------ | --------------- |
| Execution history: first page               | 18     | 23              |
| Page 400                                    | 28     | 179             |
| One workflow, form, status or person        | 14–20  | 16–27           |
| An action no run has                        | 433    | 1,022           |
| List of workflows, with run counts          | 14     | 18              |
| Sending a form, without a workflow          | 48     | 62              |
| Sending a form, with one on                 | 43     | 51              |

**After the hardening of 31 December**, measured again back to back with the release before it, on a busier machine, so only the comparison counts:

| Median milliseconds                | Before | After |
| ---------------------------------- | ------ | ----- |
| Sending a form, without a workflow | 85     | 100   |
| Sending a form, with one on        | 93     | 118   |
| Execution history: first page      | 33     | 53    |
| One person's runs                  | 58     | 25    |
| 300 responses followed, in seconds | 24.3   | 22.2  |

Differences go both ways, and each was measured once, so they show no large slowdown but can't rule out a small one.

- **Sending a form is no slower** with workflows: they run afterwards. The difference in the first table is noise.
- The slowest search is for an action nothing used, because no index covers it. It reads the workspace's runs, and every query stops after 10 seconds.
- Counting a workflow's runs takes about 6 ms once it has 10,000, where counting stops. A page of 100 such workflows would take about 0.6 seconds; that is an estimate from 20.
- **Following, contacts and tags:** 300 responses at once took 21.2 seconds in one process with 4 jobs at once, 14 a second. Each response is three jobs.
- **A slow email provider doesn't hold up the rest.** The same work took 24.1 seconds while every email took 5 seconds to hand over, because emails may use half the slots.
- **Emails are slowed on purpose:** at most 4 a second for all businesses (`CUSTOMER_EMAIL_PER_SECOND`), and 30 in 10 minutes for one form. The daily limits are reached long before the server's own.

```sh
MONGODB_URI='mongodb://127.0.0.1:27017/?replicaSet=...' node test/automation-capacity.mjs
MONGODB_URI='mongodb://127.0.0.1:27017/?replicaSet=...' MONGO_CONTAINER=<container> node test/email-drill.mjs
```

The first takes under two minutes. The second measures nothing: it kills servers and restores a backup, and fails if anyone is emailed twice ([runbooks/customer-email.md](runbooks/recovery.md)).

## Analytics storage

Measured on 1 January 2027 with `test/analytics-capacity.mjs`, on the same machine: 196,800 page views in 49,200 visits. Bytes for each record.

| Record       | Data | On disk | Indexes | Kept             |
| ------------ | ---- | ------- | ------- | ---------------- |
| Page view    | 509  | 265     | 463     | 90 days          |
| Visit        | 779  | 324     | 620     | 13 months        |
| Deletion key | 381  | 165     | 229     | while its visits |

A website that reaches the default limit of 10,000 events every day comes to about **1.8 GB**, at four pages a visit: 0.6 GB of page views and 1.2 GB of visits. With one page a visit it is about **5.5 GB**, the worst case at the usual retention, because there are four times as many visits. Most websites send far less. [When to act](runbooks/analytics-limits.md#storage).

One process stored 140 to 160 events a second.

### Beside a flood

What else the server does, alone and while 60 connections send analytics messages to three websites, in one process. Median milliseconds. The times alone vary by about a tenth from run to run.

| Request                      | Alone | Beside 200 messages a second | Beside about 1,150, all it could take |
| ---------------------------- | ----- | ---------------------------- | ------------------------------------- |
| A form response              | 90    | 219                          | 1,008                                 |
| Signing in                   | 613   | 746                          | 977                                   |
| A page that needs signing in | 26    | 85                           | 346                                   |
| A withdrawal                 | 30    | 69                           | 368                                   |
| A deletion                   | 64    | 136                          | 614                                   |

- **Nothing failed**, and the slowest of all took 1.4 seconds.
- **The release before is the same** at full speed: 977, 1,010, 339, 356 and 701.
- At most 10 messages are stored at a time, so the database stays free for the rest. What is left is reading each request and answering it. One Node.js process does that for everything, so it can be made busy.
- 200 messages a second would be 17 million a day.

**What remains open, and is accepted for the pilot** (owner decision, 2027-01-01: no added infrastructure):

- A flood slows every request of a process, forms and sign-in included. The limits protect the database and the numbers, not the time that reading and refusing each message takes.
- An attacker with many addresses isn't stopped by a limit for each address.
- These numbers come from one computer with its database in memory. Render and Atlas will differ.

**Write down during staging and the pilot,** each week: the most requests in a minute, the processor's use, the time a form takes (median and the slowest 5%), how often `/health/analytics` said `busy` or `refused`, and how many events the largest website sends.

**Look at it again** when one of these happens. Then choose between turning messages away before they reach the server and running analytics in a process of its own:

| Sign                                                                   | Why there                                    |
| ---------------------------------------------------------------------- | -------------------------------------------- |
| More than 50 analytics messages a second for 5 minutes                 | A third of what one process stored here      |
| The slowest 5% of form responses take more than 1 second for 5 minutes | People notice, and some give up              |
| The processor is over 70% busy for 15 minutes                          | Little is left for a peak                    |
| `busy` on two days of a week, without one website or robot to blame    | The server is too small for ordinary traffic |

```sh
MONGODB_URI='mongodb://127.0.0.1:27017/?replicaSet=...' node test/analytics-capacity.mjs storage
MONGODB_URI='mongodb://127.0.0.1:27017/?replicaSet=...' node test/analytics-capacity.mjs load 200
```

Without a number, `load` sends as fast as it can. Each takes about a minute.
