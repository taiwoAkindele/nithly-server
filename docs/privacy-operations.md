# Privacy operations

What personal data the marketing platform holds today, where, for how long and who can see it; the rules that keep it out of everywhere else; and how these operations extend to modules not built yet. This describes the software. It doesn't by itself make Nithly or a customer compliant with any law; the open organisational and legal decisions are in [legal-responsibilities.md](legal-responsibilities.md).

## What is held

| Data                                                     | Where                              | Kept                                                      | Who can see it                             |
| -------------------------------------------------------- | ---------------------------------- | --------------------------------------------------------- | ------------------------------------------ |
| Team members: name, email, sessions                      | `users`, `sessions`, `memberships` | While the account exists; sessions expire                 | The person; workspace members see the team |
| Respondents' answers and email                           | `submissions`                      | The workspace's retention (365 / 30 / 30 days by default) | Workspace members with `submissions.read`  |
| Marketing consent evidence                               | `consent_records`                  | With its response                                         | `submissions.read`                         |
| What happened to a response (no answers)                 | `submission_events`                | With its response                                         | `submissions.read`                         |
| Conversions (counts, no personal data)                   | `conversions`                      | Not deleted                                               | Workspace reports (not built)              |
| Team email deliveries (recipient ID, status)             | `notification_deliveries`          | With their response                                       | `forms.read` (recent ones, on the form)    |
| Audit events (who changed what, no answers or addresses) | `audit_events`                     | 365 days                                                  | Nithly support; no screen yet              |
| Workspace privacy policy link (optional)                 | `privacy_settings`                 | While the workspace exists                                | Owners; shown publicly on hosted forms     |

**Analytics** (on by default; [api/analytics.md](api/analytics.md)):

- **What's held:** visits and page views from visitors who gave tracking consent on the business's website. That means random browser and visit references, path-only page addresses with anything identifying replaced, the referring site's domain, campaign tags and device type. Kept in `analytics_sessions` (13 months from last seen) and `analytics_page_views` (90 days).
- **Attribution snapshots:** on submissions and conversions, holding channels, tags and pages only, never a reference. They stay with the conversion after the response is deleted.
- **Never held:** IP addresses, user agents, form values or page content.
- **Withdrawal:** stops collection and clears the browser's tracking references; it deletes nothing. Deleting a browser's past visits is the separate `nithly('forget')` request, which a business can offer its visitors before or after they withdraw. It uses a restricted deletion credential: a random key the browser keeps for that alone, held server-side only as a digest (`analytics_deletion_keys`), scoped to one visitor and environment, expiring with the visits and removed when used. Otherwise visits expire under retention. Neither touches responses or conversions.
- **A limit to state in notices:** visitor references can't be searched or exported in the personal-data tools, because nobody can show a random reference is theirs.
- **Arrival context** (`ANALYTICS_ARRIVAL_CONTEXT`) records a submission's campaign tags, referring site and landing page without tracking consent. It's on by default; its legal basis (decision A4) is decided before go-live.

Contacts and campaigns don't exist yet.

## Rules that keep personal data where it belongs

- **References, not values.** Job payloads, audit details, delivery records, receipts and download tickets hold identifiers and counts only. Answers and respondent addresses are never in them. A person's download ticket stores response IDs, not their address, and download codes travel in request bodies, never in addresses.
- **No personal data in addresses.** Email searches and personal data requests send the address in the request body. Dashboard URLs carry IDs only.
- **Logs.** The server logs only JSON events with a request ID and a short code (`request_failed`, `job_runner_failed`, `export_failed`, …). Errors returned to the browser carry a message and a request ID, never the input that failed. Rate-limit keys are stored as digests.
- **Notification emails** carry the form's and website's names and a link, never answers or the respondent's address.
- **Browser.** The dashboard keeps responses and personal data in memory only, never in browser storage.
- **Public host.** Hosted forms set no cookies and drop any sent; they show only the form, its notice and a link to the business's privacy policy.
- **Synthetic data only** in development and tests. The test suite includes an end-to-end check that a respondent's address and answers appear in none of the places above.
- **API submissions.** The server stores key verifiers. The owner sees the full key once, and website archiving revokes all keys permanently. API responses use the standard copy, export, retention and erasure workflows. Live opt-ins record the consent wording and published version shown by the business. Test responses use test retention and record no consent evidence.

## Deletion and its limits

A response is deleted on request ([runbooks/personal-data-requests.md](runbooks/personal-data-requests.md)) or when its retention runs out ([runbooks/retention.md](runbooks/retention.md)): answers, consent record, history and receipts are erased, waiting emails cancelled, and the conversion keeps counting with nothing personal. Hiding is never presented as deletion: a restricted response is labelled restricted, not deleted.

Deletion also removes the response's team email delivery records. Not reached by deletion: exported files and copies already sent, delivered emails, and database backups until they expire.

## Nithly support access

Support acts on production data only through the audited scripts (`support:approve-collection`, `support:recover-domain`) or, for requests over 500 records, by hand under a ticket with the owner's approval. Who may hold production database access, how it is granted and reviewed, and how such access is logged are owner decisions not yet made.

## Extending to future modules

When these are built, each must follow the same rules. Each must extend the existing operations rather than add parallel ones.

The mechanism already exists:

- **Erasure.** A module that keeps anything about a response registers a participant in the erasure registry (`src/platform/erasure`), which runs inside the deletion transaction.
- **The manifest.** Each collection is declared in `test/collection-manifest.mjs` with its `personal` and `response` columns. The tests fail when a collection holding respondent data isn't reached by erasure ([architecture.md](architecture.md#erasure)).
- **Downstream work.** It reacts to durable events, and re-checks that its record still exists when it runs, so deleted data is never recreated.

For each future module:

- **Contacts.** Contacts built from responses join the personal data search, copy and deletion (a person's copy and deletion cover their contact record and its activity). Deduplicate only by approved identity keys (the exact email within a workspace), keep provenance, and never overwrite a verified value or a consent silently.
- **Marketing consent and suppression.** Consent records are already indexed by workspace and address. A future email module must check, at send time, that consent was given for that purpose and not withdrawn, and keep a suppression list of withdrawn and deleted addresses (as digests) so a deleted contact isn't re-added and mailed.
- **Analytics (built).** Collect nothing before tracking consent; stop and clear tracking identifiers on withdrawal, keeping only the restricted deletion credential; keep tracking consent separate from marketing consent. Visitor identifiers are never used to merge contacts, and conversions keep no reference to a visitor.
- **Campaigns and attribution.** Store campaign parameters, not raw URLs or query strings; attribution data joins the person's copy and deletion where it is linked to a contact.
