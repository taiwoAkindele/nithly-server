# Runbook: domains and website limits

For Nithly support and operators. Run commands against the intended environment only; check `MONGODB_DATABASE` before every change.

## A customer can't verify their domain

Ask for the result shown on the website page:

- **Record not found yet**: the TXT record is missing or still propagating. Check that it is named `_nithly-verification.<host>` exactly. Many DNS providers add the domain automatically, so the customer should enter only `_nithly-verification` (or `_nithly-verification.shop` for `shop.example.com`). Check from outside: `nslookup -type=TXT _nithly-verification.<host>`.
- **A different code was found**: an older code is published. Replace its value with the one on the page.
- **Your domain's DNS didn't answer**: the domain's name servers failed or timed out. Try again later; if it persists, the customer's DNS host is at fault.
- **This code has expired**: codes last 7 days. Use **Get a new code** and update the record.
- **Another workspace has verified this domain**: see below.

Verification covers the exact host: `www.lagosshop.ng` and `lagosshop.ng` are separate domains.

## Recovering a domain held by another workspace

There is no automatic takeover. A workspace that verified a host keeps it until it releases it, or until support moves it after review.

1. Confirm in the ticket that the claimant's website shows **Another workspace has verified this domain**, and get the claimant's website ID from its page address (`/organizations/<orgId>/websites/<websiteId>`).
2. Ask the claimant to get a new code if theirs has expired, and to publish their record. Their record is the fresh proof; their DNS must show it at the time of recovery.
3. Where appropriate, contact the holding workspace's owners first. They can release the domain themselves.
4. Run a dry run. It checks the claimant's record in DNS now and reports what would change, without changing anything:

   ```powershell
   pnpm support:recover-domain --hostname <host> --website <claimant website id> --reference <ticket> --operator <your staff id>
   ```

5. If the dry run reports the expected workspaces, run it again with `--apply --confirm <database>`, using the database name the tool printed.

The recovery releases the holder's domain (reason `support_recovery`) and verifies the claimant's, in one transaction, with an audit event in each workspace naming the ticket and operator. **Nothing else moves**: the holder keeps its website, history and all other data. It refuses without changing anything if the claimant's current, unexpired code isn't in DNS, if the claimant website is archived, or if anything changed meanwhile.

Disputed cases (both sides show control, legal claims) are escalated, not recovered.

## Changing a workspace's website limit

The default is `DEFAULT_WORKSPACE_WEBSITES` (10). To set a workspace's own limit, as an operator with database access:

```js
db.organizations.updateOne({ _id: '<orgId>' }, { $set: { websiteLimit: 25 } });
```

Remove the override with `$unset: { websiteLimit: '' }`. Lowering the limit below the current active count doesn't archive anything; it only stops new adds and restores. Concurrent adds always see the new limit.

## Audit retention

Audit events are removed `AUDIT_RETENTION_DAYS` (default 365) after they occur. Events written before retention existed have no `purgeAt` and are kept until a backfill is approved.
