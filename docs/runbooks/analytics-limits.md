# Analytics limits

A workspace's websites may each send `ANALYTICS_DAILY_EVENTS` production events per UTC day (development: `ANALYTICS_DAILY_EVENTS_DEVELOPMENT`). Over it, events are dropped until the next day, and the website's Analytics panel tells the owners. Forms and conversions are never affected.

To give one workspace a different production allowance (until subscriptions set it):

```
pnpm support:analytics-limit --workspace <workspace id> --events 250000
pnpm support:analytics-limit --workspace <workspace id> --events 250000 --apply --confirm <database>
```

`--default` instead of `--events` removes the workspace's own allowance, so the configured default applies. Without `--apply` the script only reports what would change. It names the database it targets, and changes nothing without `--confirm <database>`.

The security limits (batches per client) and protection limits (batch size) are never set per workspace.
