import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import type { WorkspaceScope } from '../access/scopes.js';

export type ErasureContext = { now: Date; reason: string };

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
};

@Injectable()
export class Erasure {
  private readonly participants = new Map<string, ErasureParticipant>();

  register(participant: ErasureParticipant) {
    this.participants.set(participant.name, participant);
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
