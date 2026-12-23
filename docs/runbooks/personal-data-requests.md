# Runbook: personal data requests

For workspace owners and Nithly support. A person can ask a business what it holds about them, for a copy, to correct it, to restrict its use, to stop marketing, or to delete it. The business decides whether a request is valid; this is how to carry it out in Nithly. It is not legal advice, and it doesn't make a workspace compliant with any law by itself.

## First, check who is asking

Act only for the person the records are about, or someone with their documented authority. Reply to the address the records hold, not a different one given in the request. Never send a copy to an address you haven't confirmed belongs to them. Note the request, its date and what you did, outside Nithly if your business keeps a register.

## Finding their records

Settings → Workspace → **Personal data** (needs permission to view responses). Enter the exact email address. It finds every response with that address across the workspace's forms, in production and test, only for forms with an email question. The address is sent in the request body and isn't kept in the page's address or the browser's storage.

## The actions

| The person asks to    | Where                                                              | What happens                                                                                     |
| --------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| See or receive a copy | Personal data → **Download a copy**                                | A JSON file of every response, its answers, consent and keep-until date                          |
| Correct an answer     | The response (Responses tab) → **Correct**                         | The answer is changed; the history records the question, the time and who, not the old value     |
| Restrict its use      | The response → actions → **Restrict processing**                   | Kept and readable, but left out of exports and team emails, not correctable, held past retention |
| Stop marketing        | Personal data → **Withdraw marketing consent**, or on the response | Every consent is marked withdrawn with your name; the responses stay                             |
| Delete one response   | The response → actions → **Delete response**                       | Answers, consent record and history erased; the conversion stays counted with nothing personal   |
| Delete everything     | Personal data → **Delete all records** (type the address again)    | Every response for the address is erased the same way                                            |

Every action is recorded in the audit log, without the person's data.

## What deletion doesn't reach

- **Copies already made**: CSV exports, copies sent to the person, and team emails already delivered. Ask whoever holds them to delete them.
- **Backups**: deleted responses remain in database backups until those expire ([retention.md](retention.md#backups)).
- **Responses without an email question** can't be found by address; find them on the form's Responses tab by date and delete them there.

## More than 500 records

The copy and deletion are refused above 500 records for one address. Support handles these by hand, against the production database, under a ticket, with the owner's approval; there is no tool for it yet.
