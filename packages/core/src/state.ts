export const EXECUTION_STATES = [
  "proposed",
  "denied",
  "awaiting_approval",
  "rejected",
  "expired",
  "authorized",
  "executing",
  "succeeded",
  "failed",
  "outcome_unknown",
] as const;

export type ExecutionState = (typeof EXECUTION_STATES)[number];

/**
 * Every allowed state change. `executing` can only be entered from
 * `authorized`: that single edge is what guarantees a handler never runs
 * without a recorded authorization. `executing` to `executing` is a retry
 * after a restart, which is again only reachable from an authorized run.
 */
const TRANSITIONS: Readonly<Record<ExecutionState, readonly ExecutionState[]>> = {
  proposed: ["denied", "awaiting_approval", "authorized"],
  awaiting_approval: ["authorized", "rejected", "expired", "denied"],
  authorized: ["executing", "denied"],
  executing: ["succeeded", "failed", "outcome_unknown", "executing"],
  outcome_unknown: ["succeeded", "failed"],
  denied: [],
  rejected: [],
  expired: [],
  succeeded: [],
  failed: [],
};

export function allowedTransitions(from: ExecutionState): readonly ExecutionState[] {
  return TRANSITIONS[from];
}

export function canTransition(from: ExecutionState, to: ExecutionState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminal(state: ExecutionState): boolean {
  return TRANSITIONS[state].length === 0;
}
