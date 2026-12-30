import type { RunStatus } from '@nithly/contracts';
import type { ActionResult } from './definitions.js';
import type { StoredRunAction } from './automation.repository.js';

/** An action that isn't settled yet. */
export const isOpen = ({ status }: Pick<StoredRunAction, 'status'>) =>
  status === 'waiting' || status === 'running';

/** A run's status, from its actions'. */
export const runStatusOf = (actions: readonly Pick<StoredRunAction, 'status'>[]): RunStatus => {
  const some = (...statuses: StoredRunAction['status'][]) =>
    actions.some(({ status }) => statuses.includes(status));
  if (some('waiting', 'running')) {
    return 'waiting';
  }
  if (some('failed', 'unconfirmed')) {
    return 'failed';
  }
  if (some('done')) {
    return some('skipped', 'cancelled') ? 'partial' : 'succeeded';
  }
  return some('skipped') ? 'skipped' : 'cancelled';
};

export type FinalResult = Exclude<ActionResult, { kind: 'wait' | 'retry' }>;

/** An action with its final result. */
export const settled = (
  { id, type, attempts, startedAt }: StoredRunAction,
  result: FinalResult,
  now: Date,
): StoredRunAction => ({
  id,
  type,
  attempts,
  ...(startedAt && { startedAt }),
  status: result.kind,
  ...(result.reason && { reason: result.reason }),
  finishedAt: now,
});
