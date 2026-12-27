# Runbook: real data collection, reviews and suspensions

For Nithly support and operators. Run commands against the intended environment only; check `MONGODB_DATABASE` before every change.

## How workspaces start collecting

Workspaces activate themselves. No one at Nithly approves them. A workspace takes real (production) responses on a live form, on an active website with a verified domain, once **all** of these hold:

1. Its retention periods are confirmed.
2. Support has placed no hold on it (under review, rejected or suspended).

Legal agreements (the service agreement, DPA and SLA) are completed at business onboarding, outside Nithly, so they never block collection here.

A privacy policy link is optional and never blocks. Nithly asks for no business name or privacy email.

The one rule is `collectionBlockers` (`packages/contracts/src/forms.ts`), applied by intake inside its transaction, by the hosted page and by the dashboard. Activation confirms that **Nithly's platform requirements** are met. It is not a legal certification, and it doesn't approve the business's compliance: the business stays responsible for its notices, lawful basis and conduct.

## Exceptions: reviews and suspensions

Use these when abuse, phishing or spam is reported, when a workspace breaks the acceptable use policy, when prohibited or high-risk data collection is found, or on support's own judgement. **Nithly has no automatic risk detection yet:** every review starts from a report or a support decision.

| Action    | From                            | To           | Effect on real responses                |
| --------- | ------------------------------- | ------------ | --------------------------------------- |
| `flag`    | no hold, rejected               | under review | Stop                                    |
| `approve` | under review, rejected          | no hold      | Resume only if every requirement is met |
| `reject`  | under review                    | rejected     | Stay stopped                            |
| `suspend` | no hold, under review, rejected | suspended    | Stop                                    |
| `restore` | suspended                       | no hold      | Resume only if every requirement is met |

```powershell
pnpm support:approve-collection --workspace <id> --action <flag|approve|reject|suspend|restore> --reason <reason> --reference <ticket> --operator <your staff id> [--note "<short internal note>"]
```

- Reasons: `reported_abuse`, `suspicious_activity`, `policy_violation`, `prohibited_data`, `support_flag`, `resolved`, `other` (`migrated_revocation` is used by the migration only).
- Every run is a dry run first: it reports the hold before and after, what would still block real responses (`blockersAfter`) and whether the workspace could collect. Run it again with `--apply --confirm <database>`, using the database name the tool printed.
- A hold takes effect at once, including for a response arriving at that moment (it conflicts with the intake transaction). Hosted pages show the form as closed. Test responses keep working.
- The note is for support only: keep it short and free of personal data. The workspace sees only its status ("under review", "suspended"), never the reason or the note.
- Every decision is kept on the workspace record (the last 100) and in the audit log (`workspace.collection_flagged`, `_review_approved`, `_review_rejected`, `_suspended`, `_restored`) with the actor `support`, the ticket and the reason code.
- Nothing a workspace does lifts a hold: changing privacy settings has no effect on it. And no support action satisfies a missing requirement.
- The earlier `--revoke` flag still works and means `--action suspend`.

## Moving from support approval (once per environment)

Before self-service activation, support approved each workspace. Run once per environment, with the owner's approval:

```powershell
pnpm support:migrate-collection --operator <your staff id>          # dry run
pnpm support:migrate-collection --operator <your staff id> --apply --confirm <database>
```

It keeps every approval record and audit event, and suspends (reason `migrated_revocation`) any workspace whose approval support last withdrew, so a past refusal never becomes eligibility. Previously approved workspaces get no hold; like every workspace, they collect once their owners accept the agreements. Running it again changes nothing.

## What customers see

The Privacy page, Home and each form's Share tab list what's left to do in plain words, or say the workspace is under review or suspended with a support contact. Test responses from Preview always work and never count.
