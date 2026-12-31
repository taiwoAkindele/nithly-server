# Responding to a leaked API key

1. Ask an authorized workspace owner to revoke the key under **Website → API keys**. The display prefix helps identify the key. Never request the full credential in a ticket or message.
2. Check the workspace audit log for `api_key.created` and `api_key.revoked`. Record the key ID, website, environment and incident window. Archiving a website revokes every active key in the same transaction.
3. Through the approved support access process, scope received events to the workspace and the time window. Match `submission_events.details.apiKeyId` to the affected key ID. Use the response IDs to review submissions in the dashboard. Do not copy answers or credentials into the incident record.
4. Tell the business which key was revoked and which website and environment were affected. Ask them to revoke any other copies exposed in the same place, replace credentials on their server, and review affected responses. Mark spam or use the normal personal-data procedures as appropriate. Restoring an archived website does not reactivate its keys.

After a restored backup, keys revoked since then are revoked again from the safety ledger, before any request is answered. If the ledger doesn’t cover everything since the backup, every key is revoked ([recovery.md](recovery.md)).
