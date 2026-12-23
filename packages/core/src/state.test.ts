import { describe, expect, it } from "vitest";
import { allowedTransitions, canTransition, EXECUTION_STATES, isTerminal } from "./state.js";

describe("execution states", () => {
  it("lets an execution start running only once it is authorized", () => {
    const sources = EXECUTION_STATES.filter((from) => canTransition(from, "executing"));
    // From `executing` itself it is a retry after a restart, never a first start.
    expect(sources).toEqual(["authorized", "executing"]);
  });

  it("grants authorization only to a fresh or approved proposal", () => {
    const sources = EXECUTION_STATES.filter((from) => canTransition(from, "authorized"));
    expect(sources).toEqual(["proposed", "awaiting_approval"]);
  });

  it("reaches success only through execution", () => {
    const sources = EXECUTION_STATES.filter((from) => canTransition(from, "succeeded"));
    expect(sources).toEqual(["executing", "outcome_unknown"]);
  });

  it("treats refusals and results as final", () => {
    const terminal = EXECUTION_STATES.filter(isTerminal);
    expect(terminal).toEqual(["denied", "rejected", "expired", "succeeded", "failed"]);
  });

  it("never returns to the starting state", () => {
    for (const from of EXECUTION_STATES) {
      expect(allowedTransitions(from)).not.toContain("proposed");
      expect(canTransition(from, from)).toBe(from === "executing");
    }
  });
});
