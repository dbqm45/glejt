export {
  defineCapability,
  type Capability,
  type CapabilityDefinition,
  type CheckContext,
  type HandlerContext,
  type PolicyDecision,
  type Precondition,
  type PreconditionResult,
  type Risk,
} from "./capability.js";
export { Checkpointer, createCheckpointer, type CheckpointerOptions } from "./checkpointer.js";
export { OutcomeUnknownError } from "./errors.js";
export type { EvidenceDraft, EvidenceRecord, EvidenceType } from "./evidence.js";
export type { AgentIdentity, Principal } from "./identity.js";
export { createKernel, Kernel, type KernelOptions, type Outcome, type Proposal } from "./kernel.js";
export { MemoryStore } from "./memory-store.js";
export {
  allowedTransitions,
  canTransition,
  EXECUTION_STATES,
  isTerminal,
  type ExecutionState,
} from "./state.js";
export type {
  CreateExecutionResult,
  ErrorInfo,
  ExecutionRecord,
  IdempotencyRef,
  IdempotencySettlement,
  LedgerHead,
  Store,
  StoredCheckpoint,
  TransitionRequest,
} from "./store.js";
