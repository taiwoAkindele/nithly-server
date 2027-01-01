# Runbook: cleaning recorded page addresses

Page addresses are cleaned before they are stored ([rules](../api/analytics.md#page-addresses)). When the rules change, or a website's owners add their own, what was recorded earlier stays as it was. This command cleans it. **The old addresses can't be brought back.**

Run it when a business asks for it, or after a release that changes the rules. An owner first adds their rule on the website page: the command uses the rules that are there.

```
pnpm support:analytics-paths --workspace <workspace id> --website <website id> --operator <you> --reference <ticket>
pnpm support:analytics-paths --workspace <workspace id> --website <website id> --operator <you> --reference <ticket> --apply --confirm <database>
```

1. Without `--apply` it only counts. Check the database it names, and `rules`.
2. Agree with the business that it can't be undone.
3. Run it with `--apply`. `remaining` must be 0. If it isn't, run it again.
4. **Keep the report in the ticket:** workspace, website, `rules` and the date. A restored backup doesn't know about it.

**What it changes:** the address of each page view, each visit's first page, the first page kept with responses and their conversions, and the pages on campaigns. Nothing else, so no total in a report changes. Rows that become the same address are added up.

**Campaign pages under a hidden address are no longer counted on their own.** `/staff/ada` and `/staff/bola` are both `/staff/:id` afterwards, and counting that for a campaign would credit it with visits to the other. They stay listed as "Not counted". The campaign's visits, conversions and sources are as before: they come from its links. Campaign pages are changed first, so at no moment do they count the others' visits.

**Two pages of one campaign that become the same one** are kept once, as the one that was added first. `merged` says how many went. Visits, conversions and the campaign stay.

**Safe to stop and repeat.** It works through 500 records at a time and writes only what still holds the old address. Stopped anywhere, it can be run again and does what is left. Visits can come in meanwhile. Two runs at once do no harm, though one may fail and say so.

**Not while an earlier release still takes in visits:** that one stores addresses by the earlier rules. Wait until the rollout is finished.

**What it doesn't touch:** links that the business made for campaigns. Those are addresses that the business typed.

It is audited as `website.recorded_paths_cleaned`, with the operator, the ticket and the numbers, and no address.

## After a backup was put back

A backup holds the addresses as they were, and lacks rules that were added since. Before visits are counted or anyone opens reports:

1. Keep `VISIT_ANALYTICS=off` while recovering.
2. From the tickets, list every clean-up since the backup was made. The log helps: `audit` lines with `website.recorded_paths_cleaned` and `website.hidden_paths_changed` name the website, not the rule.
3. Have the owners add their rules again, or confirm that they are there.
4. Run the command for each of those websites until `remaining` is 0.
5. Then set `VISIT_ANALYTICS=on`.
