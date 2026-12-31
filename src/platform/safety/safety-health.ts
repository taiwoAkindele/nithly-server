import { Injectable } from '@nestjs/common';
import { Continuity } from './continuity.js';
import { LedgerRepository } from './ledger.repository.js';

/**
 * `recovery`: nothing runs until an operator has put a restored database right.
 * `ledger_unreachable` and `ledger_behind`: a restore now would lose what only the ledger keeps.
 */
export type SafetyProblem = 'recovery' | 'ledger_unreachable' | 'ledger_behind';

const behindAfterMs = 5 * 60_000;
const rememberMs = 15_000;

@Injectable()
export class SafetyHealth {
  private remembered: { at: number; problems: Promise<SafetyProblem[]> } | undefined;

  constructor(
    private readonly continuity: Continuity,
    private readonly ledger: LedgerRepository,
  ) {}

  private async read(now: number): Promise<SafetyProblem[]> {
    const recovery = (await this.continuity.locked()) !== null;
    if (!this.ledger.configured) {
      return recovery ? ['recovery'] : [];
    }
    const answer = await this.continuity.ledgerAnswer();
    return [
      ...(recovery ? (['recovery'] as const) : []),
      ...(answer
        ? !recovery && now - answer.copiedThrough.getTime() > behindAfterMs
          ? (['ledger_behind'] as const)
          : []
        : (['ledger_unreachable'] as const)),
    ];
  }

  /** For a health check from outside: remembered briefly. */
  problems(now = Date.now()) {
    if (!this.remembered || now - this.remembered.at >= rememberMs) {
      const problems = this.read(now);
      this.remembered = { at: now, problems };
      problems.catch(() => {
        this.remembered = undefined;
      });
    }
    return this.remembered.problems;
  }
}
