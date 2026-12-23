import {
  hashEntry,
  hashRecord,
  merkleRoot,
  newSalt,
  nextEntry,
  type LedgerEntry,
  type LedgerExport,
  type LedgerRecord,
} from "@glejt/ledger";
import type { EvidenceDraft, EvidenceRecord } from "./evidence.js";
import { StateConflictError } from "./errors.js";
import { canTransition } from "./state.js";
import type {
  CreateExecutionResult,
  ExecutionRecord,
  IdempotencyRef,
  LedgerHead,
  Store,
  StoredCheckpoint,
  TransitionRequest,
} from "./store.js";

/** One tenant's ledger: the entries, the records they stand for, and the checkpoints. */
interface TenantLedger {
  readonly entries: LedgerEntry[];
  readonly records: LedgerRecord[];
  readonly checkpoints: StoredCheckpoint[];
}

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
  readonly #ledgers = new Map<string, TenantLedger>();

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
      if (current.state !== request.from || current.rev !== request.expectedRev) {
        throw new StateConflictError(
          `Execution ${request.executionId} is ${current.state} at revision ${String(current.rev)}, expected ${request.from} at revision ${String(request.expectedRev)}`,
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
          rev: current.rev + 1,
          updatedAt: request.at,
          ...(request.output !== undefined && { output: request.output }),
          ...(request.error !== undefined && { error: request.error }),
          ...(request.approval !== undefined && { approval: request.approval }),
          ...(request.deadlineAt !== undefined && { deadlineAt: request.deadlineAt }),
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

  listAwaitingApproval(tenantId: string): Promise<ExecutionRecord[]> {
    return attempt(() =>
      this.#select(
        (record) => record.tenantId === tenantId && record.state === "awaiting_approval",
        Number.MAX_SAFE_INTEGER,
      ),
    );
  }

  listExpiredApprovals(now: string, limit: number): Promise<ExecutionRecord[]> {
    return attempt(() =>
      this.#select(
        (record) =>
          record.state === "awaiting_approval" &&
          record.approval !== undefined &&
          record.approval.expiresAt <= now,
        limit,
      ),
    );
  }

  listRecoverable(
    cutoff: { readonly deadlineBefore: string; readonly idleBefore: string },
    limit: number,
  ): Promise<ExecutionRecord[]> {
    return attempt(() =>
      this.#select(
        (record) =>
          (record.state === "executing" &&
            record.deadlineAt !== undefined &&
            record.deadlineAt < cutoff.deadlineBefore) ||
          ((record.state === "proposed" || record.state === "authorized") &&
            record.updatedAt < cutoff.idleBefore),
        limit,
      ),
    );
  }

  getLedgerHead(tenantId: string): Promise<LedgerHead> {
    return attempt(() => {
      const ledger = this.#ledgers.get(tenantId);
      return {
        size: ledger?.entries.length ?? 0,
        rootHash: rootAt(ledger?.entries ?? [], ledger?.entries.length ?? 0),
        checkpointedSize: ledger?.checkpoints.at(-1)?.size ?? 0,
      };
    });
  }

  saveCheckpoint(tenantId: string, checkpoint: StoredCheckpoint): Promise<void> {
    return attempt(() => {
      const ledger = this.#ledger(tenantId);
      const { size, rootHash } = checkpoint;
      if (!Number.isSafeInteger(size) || size < 0 || size > ledger.entries.length) {
        throw new Error(`The ledger has no state of size ${String(size)}`);
      }
      if (rootAt(ledger.entries, size) !== rootHash) {
        throw new Error(`The checkpoint does not match the ledger at size ${String(size)}`);
      }
      if (ledger.checkpoints.some((item) => item.size === size)) return;
      ledger.checkpoints.push(structuredClone(checkpoint));
      ledger.checkpoints.sort((a, b) => a.size - b.size);
    });
  }

  exportLedger(tenantId: string): Promise<LedgerExport> {
    return attempt(() => {
      const ledger = this.#ledgers.get(tenantId);
      return structuredClone({
        schema_version: 1,
        format: "glejt-ledger-export",
        tenant_id: tenantId,
        entries: ledger?.entries ?? [],
        records: ledger?.records ?? [],
        checkpoints: (ledger?.checkpoints ?? []).map((item) => item.note),
      });
    });
  }

  /** Matching executions, oldest first. Timestamps are ISO 8601 in UTC, so they sort as text. */
  #select(matches: (record: ExecutionRecord) => boolean, limit: number): ExecutionRecord[] {
    const found = [...this.#executions.values()]
      .filter(matches)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit);
    return structuredClone(found);
  }

  /** Stores an evidence record and adds its entry to the tenant's ledger. */
  #append(evidence: EvidenceDraft): void {
    const id = executionKey(evidence.tenant_id, evidence.execution_id);
    const records = this.#evidence.get(id) ?? [];
    const record: EvidenceRecord = structuredClone({ ...evidence, seq: records.length + 1 });

    const ledger = this.#ledger(record.tenant_id);
    const salt = newSalt();
    const entry = nextEntry(ledger.entries.at(-1), {
      tenant_id: record.tenant_id,
      type: record.type,
      ts: record.ts,
      record_id: record.record_id,
      record_hash: hashRecord(record, salt),
    });

    records.push(record);
    this.#evidence.set(id, records);
    ledger.entries.push(entry);
    ledger.records.push({ record_id: record.record_id, salt, record });
  }

  #ledger(tenantId: string): TenantLedger {
    let ledger = this.#ledgers.get(tenantId);
    if (ledger === undefined) {
      ledger = { entries: [], records: [], checkpoints: [] };
      this.#ledgers.set(tenantId, ledger);
    }
    return ledger;
  }
}

/** Merkle root of the first `size` entries, as lowercase hex. */
function rootAt(entries: readonly LedgerEntry[], size: number): string {
  const hashes = entries.slice(0, size).map((entry) => Buffer.from(hashEntry(entry), "hex"));
  return merkleRoot(hashes).toString("hex");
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
