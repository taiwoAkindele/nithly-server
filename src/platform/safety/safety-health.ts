import { Injectable } from '@nestjs/common';
import { Continuity } from './continuity.js';
import { LedgerRepository } from './ledger.repository.js';

/**
 * `recovery`: nothing runs until an operator has put a restored database right.
 * `unconfirmed`: this server started while the ledger is away, on a database that may be a backup.
 * `ledger_unreachable` and `ledger_behind`: a restore now would lose what only the ledger keeps.
 * `deletions_waiting`: someone asked for a deletion that hasn't been finished for minutes.
 */
export type SafetyProblem =
  'recovery' | 'unconfirmed' | 'ledger_unreachable' | 'ledger_behind' | 'deletions_waiting';

const behindAfterMs = 5 * 60_000;
const rememberMs = 15_000;

@Injectable()
export class SafetyHealth {
  private readonly checks: ((now: Date) => Promise<SafetyProblem | null>)[] = [];
  private remembered: { at: number; problems: Promise<SafetyProblem[]> } | undefined;

  constructor(
    private readonly continuity: Continuity,
    private readonly ledger: LedgerRepository,
  ) {}

  /** Something else to look at, for a module that depends on this one. */
  register(check: (now: Date) => Promise<SafetyProblem | null>) {
    this.checks.push(check);
  }

  private async read(now: number): Promise<SafetyProblem[]> {
    const found = await Promise.all(this.checks.map((check) => check(new Date(now))));
    return [...(await this.ofLedger(now)), ...found.filter((problem) => problem !== null)];
  }

  private async ofLedger(now: number): Promise<SafetyProblem[]> {
    const lock = await this.continuity.locked();
    if (lock?.why === 'unconfirmed') {
      return ['unconfirmed', 'ledger_unreachable'];
    }
    const recovery = lock !== null;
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
