import type { EvidenceDraft, EvidenceRecord } from "./evidence.js";
import { canTransition } from "./state.js";
import type {
  CreateExecutionResult,
  ExecutionRecord,
  IdempotencyRef,
  Store,
  TransitionRequest,
} from "./store.js";

interface IdempotencyEntry {
  readonly executionId: string;
  readonly actionDigest: string | null;
  status: "in_progress" | "succeeded" | "outcome_unknown";
}

/**
 * Keeps everything in process memory. For tests and local experiments only:
 * nothing survives a restart, so pending approvals and idempotency keys are lost.
 */
export class MemoryStore implements Store {
  readonly #executions = new Map<string, ExecutionRecord>();
  readonly #evidence = new Map<string, EvidenceRecord[]>();
  readonly #idempotency = new Map<string, IdempotencyEntry>();

  createExecution(request: {
    readonly execution: ExecutionRecord;
    readonly evidence: EvidenceDraft;
    readonly idempotency?: IdempotencyRef;
  }): Promise<CreateExecutionResult> {
    return attempt(() => {
      const { execution, evidence, idempotency } = request;
      const id = executionKey(execution.tenantId, execution.executionId);
      if (this.#executions.has(id)) {
        throw new Error(`Execution ${execution.executionId} already exists`);
      }
      assertSameExecution(execution.tenantId, execution.executionId, evidence);

      if (idempotency !== undefined) {
        const key = idempotencyKey(execution.tenantId, idempotency);
        const held = this.#idempotency.get(key);
        if (held !== undefined) {
          if (held.actionDigest !== execution.actionDigest) {
            return { status: "conflict", executionId: held.executionId };
          }
          return {
            status: held.status === "succeeded" ? "replay" : held.status,
            executionId: held.executionId,
          };
        }
        this.#idempotency.set(key, {
          executionId: execution.executionId,
          actionDigest: execution.actionDigest,
          status: "in_progress",
        });
      }

      this.#executions.set(id, structuredClone(execution));
      this.#append(evidence);
      return { status: "created" };
    });
  }

  transition(request: TransitionRequest, evidence: EvidenceDraft): Promise<void> {
    return attempt(() => {
      const id = executionKey(request.tenantId, request.executionId);
      const current = this.#executions.get(id);
      if (current === undefined) {
        throw new Error(`Execution ${request.executionId} not found`);
      }
      if (current.state !== request.from) {
        throw new Error(
          `Execution ${request.executionId} is ${current.state}, expected ${request.from}`,
        );
      }
      if (!canTransition(request.from, request.to)) {
        throw new Error(`Transition ${request.from} -> ${request.to} is not allowed`);
      }
      assertSameExecution(request.tenantId, request.executionId, evidence);

      if (request.idempotency !== undefined) {
        const key = idempotencyKey(request.tenantId, request.idempotency);
        const held = this.#idempotency.get(key);
        if (held?.executionId !== request.executionId) {
          throw new Error(`Execution ${request.executionId} does not hold its idempotency key`);
        }
        if (request.idempotency.settle === "released") {
          this.#idempotency.delete(key);
        } else {
          held.status = request.idempotency.settle;
        }
      }

      this.#executions.set(
        id,
        structuredClone({
          ...current,
          state: request.to,
          updatedAt: request.at,
          ...(request.output !== undefined && { output: request.output }),
          ...(request.error !== undefined && { error: request.error }),
        }),
      );
      this.#append(evidence);
    });
  }

  appendEvidence(evidence: EvidenceDraft): Promise<void> {
    return attempt(() => {
      if (!this.#executions.has(executionKey(evidence.tenant_id, evidence.execution_id))) {
        throw new Error(`Execution ${evidence.execution_id} not found`);
      }
      this.#append(evidence);
    });
  }

  getExecution(tenantId: string, executionId: string): Promise<ExecutionRecord | undefined> {
    return attempt(() =>
      structuredClone(this.#executions.get(executionKey(tenantId, executionId))),
    );
  }

  listEvidence(tenantId: string, executionId: string): Promise<EvidenceRecord[]> {
    return attempt(() =>
      structuredClone(this.#evidence.get(executionKey(tenantId, executionId)) ?? []),
    );
  }

  #append(evidence: EvidenceDraft): void {
    const id = executionKey(evidence.tenant_id, evidence.execution_id);
    const records = this.#evidence.get(id) ?? [];
    records.push(structuredClone({ ...evidence, seq: records.length + 1 }));
    this.#evidence.set(id, records);
  }
}

/** Runs a synchronous operation and reports its result or error as a promise. */
function attempt<T>(operation: () => T): Promise<T> {
  try {
    return Promise.resolve(operation());
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

// JSON-encoding the parts keeps "a" + "b|c" and "a|b" + "c" from colliding.
function executionKey(tenantId: string, executionId: string): string {
  return JSON.stringify([tenantId, executionId]);
}

function idempotencyKey(tenantId: string, ref: IdempotencyRef): string {
  return JSON.stringify([tenantId, ref.capability, ref.key]);
}

function assertSameExecution(tenantId: string, executionId: string, evidence: EvidenceDraft): void {
  if (evidence.tenant_id !== tenantId || evidence.execution_id !== executionId) {
    throw new Error("Evidence does not belong to this execution");
  }
}
