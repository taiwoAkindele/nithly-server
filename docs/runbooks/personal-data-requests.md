# Runbook: personal data requests

For workspace owners and Nithly support. A person can ask a business what it holds about them, for a copy, to correct it, to restrict its use, to stop marketing, or to delete it. The business decides whether a request is valid; this is how to carry it out in Nithly. It is not legal advice, and it doesn't make a workspace compliant with any law by itself.

## First, check who is asking

Act only for the person the records are about, or someone with their documented authority. Reply to the address the records hold, not a different one given in the request. Never send a copy to an address you haven't confirmed belongs to them. Note the request, its date and what you did, outside Nithly if your business keeps a register.

## Finding their records

Settings → Workspace → **Personal data** (needs permission to view responses). Enter the exact email address. It finds every response with that address across the workspace's forms, only for forms with an email question, and their contact. The address is sent in the request body and isn't kept in the page's address or the browser's storage.

## The actions

| The person asks to       | Where                                                                            | What happens                                                                                                                                                 |
| ------------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| See or receive a copy    | Personal data → **Download a copy**                                              | A JSON file of every response with its answers and consent, which confirmation emails they were sent, and their contact with its details, notes and timeline |
| Correct an answer        | The response (Responses tab) → **Correct**                                       | The answer is changed; the history records the question, the time and who, not the old value                                                                 |
| Correct contact details  | The contact → **Edit**                                                           | The value is changed and marked as set by the team                                                                                                           |
| Restrict its use         | The response → actions → **Restrict processing**                                 | Kept and readable, but left out of exports and team emails, not correctable, held past retention                                                             |
| Restrict their contact   | The contact → actions → **Restrict processing**                                  | Readable, but not changed by responses, edited or exported, and held past retention                                                                          |
| Stop marketing           | Personal data → **Unsubscribe**, or on the contact or response                   | Every consent is marked withdrawn and the address is remembered as opted out, even after everything else is deleted                                          |
| Stop confirmation emails | The link in any of them                                                          | That business stops writing to them about responses. For every business: [customer-email.md](customer-email.md#someone-who-wants-no-email-at-all)            |
| Delete one response      | The response → actions → **Delete response**                                     | Answers, consent record and history erased; the conversion stays counted with nothing personal                                                               |
| Delete everything        | Personal data → **Delete all records**, or the contact → **Erase personal data** | Every response for the address, and the contact with its notes, timeline and imported rows, are erased for good                                              |

Every action is recorded in the audit log, without the person's data.

**"The deletion is recorded but isn't finished yet"** means just that: don't tell the person that it is done. Nithly finishes it by itself, normally within minutes. Ask again to check: the same request then answers that it is deleted.

Deleting a **contact** is not a person's deletion request: it moves the contact to Recently deleted for 30 days and keeps the responses.

## What deletion doesn't reach

- **A marketing opt-out**: kept as a digest of the address, so nobody writes to them again by accident.
- **What the person wrote elsewhere**: a note about someone else that mentions them, or an answer in a response sent from another address.
- **A stop of confirmation emails**: kept as a keyed digest, for the same reason.
- **Copies already made**: CSV exports, copies sent to the person, and team emails already delivered. Ask whoever holds them to delete them.
- **Backups**: deleted records remain in database backups until those expire, at most `BACKUP_MAX_AGE_DAYS` (35 days or less). If one is put back, they are deleted again before anything runs ([recovery.md](recovery.md)).
- **Responses without an email question** can't be found by address; find them on the form's Responses tab by date and delete them there.

## More than 500 records

The copy and deletion are refused above 500 records for one address. Support handles these by hand, against the production database, under a ticket, with the owner's approval; there is no tool for it yet.
