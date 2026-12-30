import { Injectable } from '@nestjs/common';
import type { PersonContact } from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import type { WorkspaceScope } from '../access/scopes.js';

/** An email that was sent about a response, as the person's own copy shows it. */
export type EmailCopy = { type: string; status: string; sentAt: string | null };
export type ErasureContext = { now: Date; reason: string };
/** The reason when a person is erased, rather than one response: nothing may lead back to them. */
export const personErased = 'person_erased';

/**
 * A module's part in erasing responses: what it holds about them, and how it removes it. Each
 * module that keeps data about a response registers one, so erasure (a person's request, a
 * member deleting a response, or retention) reaches every module without knowing them.
 */
export type ErasureParticipant = {
  /** The module, for support and the completeness check. */
  name: string;
  /** The collections whose documents about a response it erases or anonymises. */
  collections: readonly string[];
  /** Inside the erasure's transaction, so every module's part commits together. */
  eraseResponses(
    session: ClientSession,
    scope: WorkspaceScope,
    submissionIds: string[],
    context: ErasureContext,
  ): Promise<void>;
  /** What a person's own copy of their data says about their responses, by response. */
  copyResponses?(
    session: ClientSession,
    scope: WorkspaceScope,
    submissionIds: string[],
  ): Promise<ReadonlyMap<string, readonly EmailCopy[]>>;
  /**
   * What it holds about a person beyond their responses (a contact, consent that outlived its
   * response), found by their address. Only a request to erase the person calls it: deleting or
   * expiring a response doesn't.
   */
  erasePerson?(
    session: ClientSession,
    scope: WorkspaceScope,
    email: string,
    context: ErasureContext,
  ): Promise<void>;
};

/**
 * The one record a workspace keeps of a person beyond their responses: their contact. The
 * contacts module provides it, so requests about a person cover it without depending on it.
 */
export type PersonRecord = {
  /** For the search page, by their address. */
  find(
    scope: WorkspaceScope,
    email: string,
    session?: ClientSession,
  ): Promise<PersonContact | null>;
  /** Responses that belong to them under another address, or none. */
  responses(scope: WorkspaceScope, contactId: string, session?: ClientSession): Promise<string[]>;
  /** Their own copy, readable. */
  copy(scope: WorkspaceScope, contactId: string, session: ClientSession): Promise<unknown>;
  /** Their consent changed: brings the record up to date in the same transaction. */
  consentChanged(scope: WorkspaceScope, email: string, session: ClientSession): Promise<void>;
};

@Injectable()
export class Erasure {
  private readonly participants = new Map<string, ErasureParticipant>();

  register(participant: ErasureParticipant) {
    this.participants.set(participant.name, participant);
  }

  private personRecord: PersonRecord | undefined;

  registerPerson(record: PersonRecord) {
    this.personRecord = record;
  }

  /** The person's contact, where the contacts module provides it. */
  get person(): PersonRecord {
    if (!this.personRecord) {
      throw new Error('No module provides the record of a person.');
    }
    return this.personRecord;
  }

  /** Erases what every module holds about a person beyond their responses. */
  async erasePerson(
    session: ClientSession,
    scope: WorkspaceScope,
    email: string,
    context: ErasureContext,
  ) {
    for (const participant of this.participants.values()) {
      await participant.erasePerson?.(session, scope, email, context);
    }
  }

  /** The emails sent about these responses, whoever sent them. */
  async emailsAbout(session: ClientSession, scope: WorkspaceScope, submissionIds: string[]) {
    const found = new Map<string, EmailCopy[]>();
    for (const participant of this.participants.values()) {
      const copies = await participant.copyResponses?.(session, scope, submissionIds);
      for (const [submissionId, emails] of copies ?? []) {
        found.set(submissionId, [...(found.get(submissionId) ?? []), ...emails]);
      }
    }
    return found;
  }

  /** Who takes part, and which collections each covers. */
  coverage() {
    return [...this.participants.values()].map(({ name, collections }) => ({ name, collections }));
  }

  /** Erases the responses from every participating module, inside the caller's transaction. */
  async eraseResponses(
    session: ClientSession,
    scope: WorkspaceScope,
    submissionIds: string[],
    context: ErasureContext,
  ) {
    if (submissionIds.length === 0) {
      return;
    }
    for (const participant of this.participants.values()) {
      await participant.eraseResponses(session, scope, submissionIds, context);
    }
  }
}
