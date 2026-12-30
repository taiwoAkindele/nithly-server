# Capacity of contacts, campaigns and background jobs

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

Measured on 30 December 2026 with `test/campaign-capacity.mjs`, on the same machine: one workspace with 1,000 campaigns, 100,000 conversions and 100,000 contacts. A quarter of everything belongs to one busy campaign. Medians of 20 requests, in milliseconds.

| Request                                 | 300,000 visits | 1,000,000 visits |
| --------------------------------------- | -------------- | ---------------- |
| Campaign list, with the busy one on it  | 526            | 1,535            |
| Campaign list, other pages              | 72             | 148              |
| Busy campaign, last 30 days             | 97             | 201              |
| Busy campaign, everything recorded      | 1,256          | 3,498            |
| Ordinary campaign, everything recorded  | 47             | 55               |
| The busy campaign's contacts, ever      | 539            | 504              |
| Sending a form, with the new indexes    | 81             | 82               |
| Sending a form, without the new indexes | 85             | 79               |

- **Sending a form is no slower** for the indexes campaigns added. The differences are noise.
- Only a campaign with very many visits is slow to show in full, and shorter periods stay quick. Visits are counted from the index alone; before that, the largest case took 8,100 ms.
- If a real campaign passes about 250,000 visits, daily totals would be the next step. Nothing measured needs them yet.

```sh
MONGODB_URI='mongodb://127.0.0.1:27017/?replicaSet=...' node test/campaign-capacity.mjs
```

It takes about four minutes, mostly making the records. `CAPACITY_VISITS`, `CAPACITY_CONVERSIONS` and `CAPACITY_CAMPAIGNS` change the size.
