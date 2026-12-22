# Runbook: turning on real responses for a workspace

For Nithly support and operators. Run commands against the intended environment only; check `MONGODB_DATABASE` before every change.

A workspace takes real (production) responses only when Nithly has approved it, on top of a live form, a verified domain and complete privacy settings. Approval is the owner's decision as Nithly's operator; this runbook is the procedure, not the policy.

## Before approving

**Do not approve any workspace until the open items in [../legal-responsibilities.md](../legal-responsibilities.md) are decided.** Until then, use synthetic data only.

When those are in place, check with the customer, and record in the ticket:

1. **Who they are.** The requester is an owner of the workspace (Settings → Workspace → General shows the owners).
2. **Privacy settings complete.** Settings → Workspace → Privacy shows only "Nithly hasn't turned on real responses for this workspace yet": the business name, a privacy contact, a policy link (or one on every form) and confirmed retention.
3. **The notice is right.** Their forms' purpose, lawful basis and privacy notice describe what they collect; the policy link works.
4. **The agreement is in place.** Whatever customer agreement and data processing terms Nithly requires have been accepted (owner decision, not yet defined).

## Approving

Find the workspace ID in its dashboard address (`/organizations/<workspaceId>/…`). Run a dry run first; it changes nothing:

```powershell
pnpm support:approve-collection --workspace <workspace id> --reference <ticket> --operator <your staff id>
```

If it reports `"changes": true` and the expected workspace, run it again with `--apply`. The audit log records `workspace.collection_approved` with the actor `support`, the ticket as its reference and your staff ID.

Published forms on verified websites start taking real responses at once. Nothing else changes.

## Withdrawing approval

For a complaint, a breach of terms or the customer's request:

```powershell
pnpm support:approve-collection --workspace <workspace id> --reference <ticket> --operator <your staff id> --revoke --apply
```

Real responses stop at once: a response arriving at that moment is refused, because intake and the withdrawal write the same record. The hosted pages say the form isn't accepting responses. Existing responses are kept and still follow their retention. The audit log records `workspace.collection_revoked`.

## What customers see

Their forms' Share tab and the Privacy page list what's left to do. Test responses from Preview always work, approved or not, and never count.
