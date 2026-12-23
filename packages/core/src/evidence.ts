import type { JsonObject } from "@glejt/ledger";
import type { ExecutionState } from "./state.js";

/**
 * Evidence is written for every state change, plus two events that change no
 * state: `duplicate_request` when a repeated proposal is answered from an
 * earlier result, and `decision_refused` when someone tried to approve,
 * reject or reconcile an execution and was not allowed to.
 */
export type EvidenceType = ExecutionState | "duplicate_request" | "decision_refused";

/**
 * One fact about an execution. Records are stored as written, so their keys
 * use the snake_case of the stored format rather than the API's camelCase.
 *
 * Records hold hashes of inputs and outputs, never the data itself.
 *
 * This is a type alias, not an interface, so that a record is JSON as far as
 * the type checker is concerned and can be hashed as it is.
 */
export type EvidenceRecord = {
  readonly schema_version: 1;
  readonly record_id: string;
  readonly execution_id: string;
  /** Position within the execution, starting at 1. Assigned by the store. */
  readonly seq: number;
  readonly type: EvidenceType;
  /** ISO 8601 timestamp in UTC. */
  readonly ts: string;
  readonly tenant_id: string;
  readonly subject: string;
  readonly agent: { readonly id: string; readonly version: string };
  /** `version` is null when the proposed capability is not registered. */
  readonly capability: { readonly name: string; readonly version: string | null };
  /** Hash binding principal, agent, capability, input and params. Null if the input was invalid. */
  readonly action_digest: string | null;
  readonly params_hash: string | null;
  readonly request_id: string | null;
  readonly detail: JsonObject;
};

/** A record before the store has assigned its position. */
export type EvidenceDraft = Omit<EvidenceRecord, "seq">;
