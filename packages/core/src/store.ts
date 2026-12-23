import type { JsonValue, LedgerExport } from "@glejt/ledger";
import type { EvidenceDraft, EvidenceRecord } from "./evidence.js";
import type { ExecutionState } from "./state.js";

export interface ErrorInfo {
  readonly code: string;
  readonly message: string;
}

export interface ExecutionRecord {
  readonly executionId: string;
  readonly tenantId: string;
  readonly subject: string;
  readonly agent: { readonly id: string; readonly version: string };
  readonly capability: { readonly name: string; readonly version: string | null };
  readonly actionDigest: string | null;
  readonly requestId: string | null;
  readonly idempotencyKey: string | null;
  readonly state: ExecutionState;
  /** The validated input. Null if the proposal never passed validation. */
  readonly input: JsonValue;
  /** Present once the execution has succeeded. */
  readonly output?: JsonValue;
  /** Present when the execution was denied, failed or has an unknown outcome. */
  readonly error?: ErrorInfo;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface IdempotencyRef {
  readonly capability: string;
  readonly key: string;
}

export type CreateExecutionResult =
  | { readonly status: "created" }
  /** An earlier execution with this key and the same action already succeeded. */
  | { readonly status: "replay"; readonly executionId: string }
  /** An earlier execution with this key is still under way. */
  | { readonly status: "in_progress"; readonly executionId: string }
  /** The key is held by an execution whose outcome is not known. */
  | { readonly status: "outcome_unknown"; readonly executionId: string }
  /** The key is held by a different action. */
  | { readonly status: "conflict"; readonly executionId: string };

/** What happens to an idempotency key when its execution changes state. */
export type IdempotencySettlement = "succeeded" | "outcome_unknown" | "released";

export interface TransitionRequest {
  readonly tenantId: string;
  readonly executionId: string;
  readonly from: ExecutionState;
  readonly to: ExecutionState;
  readonly at: string;
  readonly output?: JsonValue;
  readonly error?: ErrorInfo;
  readonly idempotency?: IdempotencyRef & { readonly settle: IdempotencySettlement };
}

/**
 * Persistence used by the kernel. Each method must be atomic: either all of
 * its effects are stored or none are.
 *
 * Every evidence record a store accepts must also get an entry in the
 * tenant's ledger, in the same atomic step.
 */
export interface Store {
  /**
   * Stores a new execution with its first evidence record. When `idempotency`
   * is given, the key is claimed in the same step; if it is already held,
   * nothing is stored and the result says by what.
   */
  createExecution(request: {
    readonly execution: ExecutionRecord;
    readonly evidence: EvidenceDraft;
    readonly idempotency?: IdempotencyRef;
  }): Promise<CreateExecutionResult>;

  /**
   * Moves an execution to a new state and appends the evidence for it. Fails
   * if the execution is not currently in `from`.
   */
  transition(request: TransitionRequest, evidence: EvidenceDraft): Promise<void>;

  /** Appends evidence that does not change the execution's state. */
  appendEvidence(evidence: EvidenceDraft): Promise<void>;

  getExecution(tenantId: string, executionId: string): Promise<ExecutionRecord | undefined>;

  /** Evidence for one execution, in the order it was written. */
  listEvidence(tenantId: string, executionId: string): Promise<EvidenceRecord[]>;

  /** The current state of a tenant's ledger. */
  getLedgerHead(tenantId: string): Promise<LedgerHead>;

  /**
   * Stores a signed checkpoint. Fails if the checkpoint does not describe
   * the ledger as it was at that size.
   */
  saveCheckpoint(tenantId: string, checkpoint: StoredCheckpoint): Promise<void>;

  /** Everything needed to verify a tenant's ledger outside this system. */
  exportLedger(tenantId: string): Promise<LedgerExport>;
}

export interface LedgerHead {
  /** Number of entries in the ledger. */
  readonly size: number;
  /** Merkle root over all entries, as lowercase hex. */
  readonly rootHash: string;
  /** Size covered by the newest stored checkpoint, or 0 if there is none. */
  readonly checkpointedSize: number;
}

export interface StoredCheckpoint {
  readonly size: number;
  readonly rootHash: string;
  /** The signed checkpoint. */
  readonly note: string;
}
