# Analytics limits

Each website may send a number of events per UTC day. Over it, events are dropped until the next day. The website page and the reports say so. Forms and conversions are never affected.

| The limit that applies                                               | Set by                                              |
| -------------------------------------------------------------------- | --------------------------------------------------- |
| 1. The website's own                                                 | `support:analytics-limit --workspace … --website …` |
| 2. Else its workspace's, which **each** of its websites gets in full | `support:analytics-limit --workspace …`             |
| 3. Else the default, 10,000                                          | `ANALYTICS_DAILY_EVENTS`                            |

A website's own number wins also when it is lower than its workspace's.

```
pnpm support:analytics-limit --workspace <workspace id> --website <website id> --events 50000
pnpm support:analytics-limit --workspace <workspace id> --website <website id> --events 50000 --apply --confirm <database>
```

`--default` instead of `--events` removes the number, so the next one in the table applies. Without `--apply` the command only reports what would change. It names the database it targets, and changes nothing without `--confirm <database>`. A new limit applies to the next message. What was dropped before isn't counted later.

**When to raise one.** The log says `analytics_limit_reached` once a day for a website, with its IDs. Look at the website page first: 10,000 events a day is a busy website, or a script or robot that reloads a page.

**What more costs.** Storage grows with events for 90 days, and with visits for 13 months: [what a website can take](#storage). Check the database's size before raising a limit.

**Not these:** the limits on messages from one address (120 a minute for a website, 600 in all), on what a server stores at once (10, and 6 of one website) and on a message's size protect the server. They are never set per workspace.

**One address can reach a website's limit by itself,** if it imitates visitors well: 120 messages a minute with 20 events each are 10,000 events in about four minutes. The day is then a real gap, because real visits are missing from then on. Look at the page with the most views, then wait for midnight UTC or set a higher limit for the day.

## Storage

Analytics shares the database with forms. **When the disk is full, MongoDB stops writing and forms fail too**, so act long before.

What one website takes when it reaches its limit every day ([measured](../performance.md#analytics-storage)):

| Limit of events a day | At four pages a visit | **At worst: one page a visit** | Worst growth                                   |
| --------------------- | --------------------- | ------------------------------ | ---------------------------------------------- |
| 10,000 (default)      | 1.8 GB                | **5.5 GB**                     | About 0.6 GB a month for 3 months, then 0.4 GB |
| 50,000                | 9 GB                  | 28 GB                          | About 3 GB a month for 3 months, then 2 GB     |

That is with the usual retention: 90 days for page views and 13 months for visits. A workspace that keeps both as long as it may (396 and 760 days) comes to about 12 GB at worst, for each website at 10,000 events.

**Count with the worst case** when you decide how many busy websites fit: on a 10 GB disk that is one, or three at four pages a visit, with room left for everything else.

Watch **disk used, as a share of the disk**, in Atlas. Set alerts for the three levels, and look once a week during the pilot, later once a month.

| Disk used | Do                                                                                                                                                                                                                                                                                                                   |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **50%**   | Look at the size of `analytics_sessions`, `analytics_page_views` and `analytics_deletion_keys`, with their indexes, and how much they grew in a week. Find the websites that reach their limit: `analytics_limit_reached` in the log. Work out when 70% comes                                                        |
| **70%**   | Raise no limit. Decide with the owner: lower the limits of the largest websites, agree on a shorter retention with those businesses, or pay for a larger disk                                                                                                                                                        |
| **85%**   | The same day: lower the limits of the largest websites, or switch analytics off (`VISIT_ANALYTICS=off`; forms go on, and reports show the gap). Then make the disk larger. Lowering a limit only slows the growth: what is stored goes as it expires, and deleted records don't always give their space back at once |

Also look when a website's limit is raised, when a workspace lengthens its retention, and when analytics is switched on for more customers. If Atlas enlarges the disk by itself, set its upper bound: each step costs money, and it isn't made smaller again by itself.

## When the health check complains

`GET /api/v1/health/analytics` is about one server and its last 15 minutes. Nothing but visits is affected.

| Code              | Means                                                                | Do                                                                                                                                                                   |
| ----------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `busy`            | 20 messages or more were left out because too many came at once      | Look in the log for `analytics_busy`. If it lasts, one website is being flooded, or the server is too small                                                          |
| `refused`         | More than 5% of at least 100 messages came too fast from one address | If no single address is to blame, all visitors share one: `TRUST_PROXY` is wrong ([proxy test](vercel-render-atlas.md#1-before-the-first-deployment-the-proxy-test)) |
| `storage_failing` | 3 messages or more couldn't be stored                                | Look at the database, as for `/health/ready`                                                                                                                         |

A website at its own daily limit isn't trouble, and doesn't show here.
