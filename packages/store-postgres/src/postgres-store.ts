import {
  canTransition,
  StateConflictError,
  type CreateExecutionResult,
  type EvidenceDraft,
  type EvidenceRecord,
  type ExecutionRecord,
  type IdempotencyRef,
  type LedgerHead,
  type Store,
  type StoredCheckpoint,
  type TransitionRequest,
} from "@glejt/core";
import {
  hashEntry,
  hashRecord,
  MerkleAccumulator,
  newSalt,
  nextEntry,
  sha256Hex,
  type LedgerEntry,
  type LedgerExport,
  type LedgerRecord,
} from "@glejt/ledger";
import pg from "pg";
import { MIGRATIONS } from "./migrations.js";

export type PostgresStoreOptions =
  | {
      /** A pool the caller owns. `close()` leaves it open. */
      readonly pool: pg.Pool;
    }
  | {
      /** For example `postgres://user:password@host:5432/database`. */
      readonly connectionString: string;
    };

const EMPTY_ROOT = new MerkleAccumulator().root().toString("hex");
const UNIQUE_VIOLATION = "23505";
/** Errors after which the same transaction can simply be tried again. */
const RETRYABLE = new Set(["40001", "40P01"]);
const MAX_ATTEMPTS = 4;

/**
 * Keeps executions, approvals, idempotency keys and the ledger in PostgreSQL,
 * so they survive a restart and can be shared by several processes.
 *
 * Every change to an execution and the evidence of it are written in one
 * transaction: either both are there afterwards or neither is.
 */
export class PostgresStore implements Store {
  readonly #pool: pg.Pool;
  readonly #ownsPool: boolean;

  constructor(options: PostgresStoreOptions) {
    if ("pool" in options) {
      this.#pool = options.pool;
      this.#ownsPool = false;
    } else {
      this.#pool = new pg.Pool({ connectionString: options.connectionString });
      this.#ownsPool = true;
      // A connection that breaks while idle (the database restarts, say) is
      // dropped by the pool. Without a listener Node would treat it as fatal.
      this.#pool.on("error", () => undefined);
    }
  }

  /**
   * Creates or updates the tables. Safe to call on every start and from
   * several processes at once: they wait for each other.
   */
  async migrate(): Promise<void> {
    await this.#transaction(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext('glejt:migrate'))");
      await db.query(
        `CREATE TABLE IF NOT EXISTS glejt_schema (
           id boolean PRIMARY KEY DEFAULT true CHECK (id),
           version integer NOT NULL
         )`,
      );
      await db.query("INSERT INTO glejt_schema (version) VALUES (0) ON CONFLICT DO NOTHING");
      const current = await db.query<{ version: number }>("SELECT version FROM glejt_schema");
      const version = current.rows[0]?.version ?? 0;
      if (version > MIGRATIONS.length) {
        throw new Error(
          `The database is at schema version ${String(version)}, newer than this version of Glejt knows (${String(MIGRATIONS.length)})`,
        );
      }
      for (const step of MIGRATIONS.slice(version)) await db.query(step);
      await db.query("UPDATE glejt_schema SET version = $1", [MIGRATIONS.length]);
    });
  }

  /** Closes the connections, if this store opened them. */
  async close(): Promise<void> {
    if (this.#ownsPool) await this.#pool.end();
  }

  createExecution(request: {
    readonly execution: ExecutionRecord;
    readonly evidence: EvidenceDraft;
    readonly idempotency?: IdempotencyRef;
  }): Promise<CreateExecutionResult> {
    const { execution, evidence, idempotency } = request;
    assertSameExecution(execution.tenantId, execution.executionId, evidence);

    return this.#transaction(async (db, rollback) => {
      try {
        await db.query(
          `INSERT INTO glejt_executions
             (tenant_id, execution_id, state, rev, created_at, updated_at,
              expires_at, deadline_at, evidence_count, record)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9)`,
          [
            execution.tenantId,
            execution.executionId,
            execution.state,
            execution.rev,
            execution.createdAt,
            execution.updatedAt,
            execution.approval?.expiresAt ?? null,
            execution.deadlineAt ?? null,
            JSON.stringify(execution),
          ],
        );
      } catch (error) {
        if (codeOf(error) !== UNIQUE_VIOLATION) throw error;
        throw new Error(`Execution ${execution.executionId} already exists`, { cause: error });
      }

      if (idempotency !== undefined) {
        const held = await claim(db, execution, idempotency);
        if (held !== undefined) {
          // Somebody else holds the key: this execution is not stored after all.
          rollback();
          return held;
        }
      }

      await append(db, evidence, 1);
      return { status: "created" };
    });
  }

  transition(request: TransitionRequest, evidence: EvidenceDraft): Promise<void> {
    return this.#transaction(async (db) => {
      const found = await db.query<{ record: string; evidence_count: number }>(
        `SELECT record, evidence_count FROM glejt_executions
          WHERE tenant_id = $1 AND execution_id = $2
            FOR UPDATE`,
        [request.tenantId, request.executionId],
      );
      const row = found.rows[0];
      if (row === undefined) throw new Error(`Execution ${request.executionId} not found`);
      const current = JSON.parse(row.record) as ExecutionRecord;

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
        const key = [
          request.tenantId,
          request.idempotency.capability,
          keyHash(request.idempotency),
        ];
        const settled =
          request.idempotency.settle === "released"
            ? await db.query(
                `DELETE FROM glejt_idempotency
                  WHERE tenant_id = $1 AND capability = $2 AND key_hash = $3 AND execution_id = $4`,
                [...key, request.executionId],
              )
            : await db.query(
                `UPDATE glejt_idempotency SET status = $5
                  WHERE tenant_id = $1 AND capability = $2 AND key_hash = $3 AND execution_id = $4`,
                [...key, request.executionId, request.idempotency.settle],
              );
        if (settled.rowCount !== 1) {
          throw new Error(`Execution ${request.executionId} does not hold its idempotency key`);
        }
      }

      const next: ExecutionRecord = {
        ...current,
        state: request.to,
        rev: current.rev + 1,
        updatedAt: request.at,
        ...(request.output !== undefined && { output: request.output }),
        ...(request.error !== undefined && { error: request.error }),
        ...(request.approval !== undefined && { approval: request.approval }),
        ...(request.deadlineAt !== undefined && { deadlineAt: request.deadlineAt }),
      };
      await db.query(
        `UPDATE glejt_executions
            SET state = $3, rev = $4, updated_at = $5, expires_at = $6, deadline_at = $7,
                evidence_count = $8, record = $9
          WHERE tenant_id = $1 AND execution_id = $2`,
        [
          next.tenantId,
          next.executionId,
          next.state,
          next.rev,
          next.updatedAt,
          next.approval?.expiresAt ?? null,
          next.deadlineAt ?? null,
          row.evidence_count + 1,
          JSON.stringify(next),
        ],
      );
      await append(db, evidence, row.evidence_count + 1);
    });
  }

  appendEvidence(evidence: EvidenceDraft): Promise<void> {
    return this.#transaction(async (db) => {
      const counted = await db.query<{ evidence_count: number }>(
        `UPDATE glejt_executions SET evidence_count = evidence_count + 1
          WHERE tenant_id = $1 AND execution_id = $2
      RETURNING evidence_count`,
        [evidence.tenant_id, evidence.execution_id],
      );
      const row = counted.rows[0];
      if (row === undefined) throw new Error(`Execution ${evidence.execution_id} not found`);
      await append(db, evidence, row.evidence_count);
    });
  }

  async getExecution(tenantId: string, executionId: string): Promise<ExecutionRecord | undefined> {
    const found = await this.#pool.query<{ record: string }>(
      "SELECT record FROM glejt_executions WHERE tenant_id = $1 AND execution_id = $2",
      [tenantId, executionId],
    );
    const row = found.rows[0];
    return row === undefined ? undefined : (JSON.parse(row.record) as ExecutionRecord);
  }

  async listEvidence(tenantId: string, executionId: string): Promise<EvidenceRecord[]> {
    const found = await this.#pool.query<{ record: string }>(
      `SELECT record FROM glejt_ledger
        WHERE tenant_id = $1 AND execution_id = $2
        ORDER BY evidence_seq`,
      [tenantId, executionId],
    );
    return found.rows.map((row) => JSON.parse(row.record) as EvidenceRecord);
  }

  listAwaitingApproval(tenantId: string): Promise<ExecutionRecord[]> {
    return this.#executions(
      `WHERE state = 'awaiting_approval' AND tenant_id = $1
       ORDER BY created_at, execution_id`,
      [tenantId],
    );
  }

  listExpiredApprovals(now: string, limit: number): Promise<ExecutionRecord[]> {
    return this.#executions(
      `WHERE state = 'awaiting_approval' AND expires_at <= $1
       ORDER BY created_at, tenant_id, execution_id
       LIMIT $2`,
      [now, limit],
    );
  }

  listRecoverable(
    cutoff: { readonly deadlineBefore: string; readonly idleBefore: string },
    limit: number,
  ): Promise<ExecutionRecord[]> {
    return this.#executions(
      `WHERE (state = 'executing' AND deadline_at < $1)
          OR (state IN ('proposed', 'authorized') AND updated_at < $2)
       ORDER BY created_at, tenant_id, execution_id
       LIMIT $3`,
      [cutoff.deadlineBefore, cutoff.idleBefore, limit],
    );
  }

  async getLedgerHead(tenantId: string): Promise<LedgerHead> {
    const found = await this.#pool.query<{ size: string; root_hash: string; checkpointed: string }>(
      `SELECT h.size, h.root_hash,
              coalesce((SELECT max(c.size) FROM glejt_checkpoints c WHERE c.tenant_id = h.tenant_id), 0)
                AS checkpointed
         FROM glejt_ledger_heads h
        WHERE h.tenant_id = $1`,
      [tenantId],
    );
    const row = found.rows[0];
    if (row !== undefined) {
      return {
        size: Number(row.size),
        rootHash: row.root_hash,
        checkpointedSize: Number(row.checkpointed),
      };
    }
    return { size: 0, rootHash: EMPTY_ROOT, checkpointedSize: 0 };
  }

  async saveCheckpoint(tenantId: string, checkpoint: StoredCheckpoint): Promise<void> {
    const { size, rootHash, note } = checkpoint;
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error(`The ledger has no state of size ${String(size)}`);
    }
    let actual = EMPTY_ROOT;
    if (size > 0) {
      const found = await this.#pool.query<{ root_hash: string }>(
        "SELECT root_hash FROM glejt_ledger WHERE tenant_id = $1 AND seq = $2",
        [tenantId, size],
      );
      const row = found.rows[0];
      if (row === undefined) throw new Error(`The ledger has no state of size ${String(size)}`);
      actual = row.root_hash;
    }
    if (actual !== rootHash) {
      throw new Error(`The checkpoint does not match the ledger at size ${String(size)}`);
    }
    await this.#pool.query(
      `INSERT INTO glejt_checkpoints (tenant_id, size, root_hash, note)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING`,
      [tenantId, size, rootHash, note],
    );
  }

  exportLedger(tenantId: string): Promise<LedgerExport> {
    // One snapshot for both queries, so the checkpoints never run ahead of the entries.
    return this.#transaction(async (db) => {
      const rows = await db.query<{
        entry: string;
        record_id: string;
        salt: string;
        record: string;
      }>(
        `SELECT entry, record_id, salt, record FROM glejt_ledger
          WHERE tenant_id = $1
          ORDER BY seq`,
        [tenantId],
      );
      const notes = await db.query<{ note: string }>(
        "SELECT note FROM glejt_checkpoints WHERE tenant_id = $1 ORDER BY size",
        [tenantId],
      );
      return {
        schema_version: 1,
        format: "glejt-ledger-export",
        tenant_id: tenantId,
        entries: rows.rows.map((row) => JSON.parse(row.entry) as LedgerEntry),
        records: rows.rows.map((row): LedgerRecord => ({
          record_id: row.record_id,
          salt: row.salt,
          record: JSON.parse(row.record) as LedgerRecord["record"],
        })),
        checkpoints: notes.rows.map((row) => row.note),
      };
    }, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  }

  async #executions(where: string, values: unknown[]): Promise<ExecutionRecord[]> {
    const found = await this.#pool.query<{ record: string }>(
      `SELECT record FROM glejt_executions ${where}`,
      values,
    );
    return found.rows.map((row) => JSON.parse(row.record) as ExecutionRecord);
  }

  /**
   * Runs `work` in a transaction. Calling `rollback` makes the transaction
   * leave nothing behind while still returning the result of `work`.
   */
  async #transaction<T>(
    work: (db: pg.PoolClient, rollback: () => void) => Promise<T>,
    begin = "BEGIN",
  ): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      const db = await this.#pool.connect();
      const state = { keep: true, broken: false };
      try {
        await db.query(begin);
        const result = await work(db, () => {
          state.keep = false;
        });
        await db.query(state.keep ? "COMMIT" : "ROLLBACK");
        return result;
      } catch (error) {
        try {
          await db.query("ROLLBACK");
        } catch {
          // The connection is beyond use; do not hand it to anyone else.
          state.broken = true;
        }
        const code = codeOf(error);
        if (code === undefined || !RETRYABLE.has(code) || attempt >= MAX_ATTEMPTS) throw error;
      } finally {
        db.release(state.broken);
      }
    }
  }
}

/**
 * Takes the idempotency key for an execution. Returns undefined if the
 * execution now holds it, or what to tell the caller if somebody else does.
 */
async function claim(
  db: pg.PoolClient,
  execution: ExecutionRecord,
  idempotency: IdempotencyRef,
): Promise<CreateExecutionResult | undefined> {
  const key = [execution.tenantId, idempotency.capability, keyHash(idempotency)];
  // If another transaction is claiming the same key right now, the insert waits
  // for it to finish. The key may be released again before we get to read it,
  // in which case we try once more.
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const inserted = await db.query(
      `INSERT INTO glejt_idempotency
         (tenant_id, capability, key_hash, execution_id, action_digest, status)
       VALUES ($1, $2, $3, $4, $5, 'in_progress')
       ON CONFLICT DO NOTHING`,
      [...key, execution.executionId, execution.actionDigest],
    );
    if (inserted.rowCount === 1) return undefined;

    const found = await db.query<{
      execution_id: string;
      action_digest: string | null;
      status: "in_progress" | "succeeded" | "outcome_unknown";
    }>(
      `SELECT execution_id, action_digest, status FROM glejt_idempotency
        WHERE tenant_id = $1 AND capability = $2 AND key_hash = $3`,
      key,
    );
    const held = found.rows[0];
    if (held === undefined) continue;
    if (held.action_digest !== execution.actionDigest) {
      return { status: "conflict", executionId: held.execution_id };
    }
    return {
      status: held.status === "succeeded" ? "replay" : held.status,
      executionId: held.execution_id,
    };
  }
  throw new Error("The idempotency key kept changing hands; try again");
}

/** Stores an evidence record and adds its entry to the tenant's ledger. */
async function append(db: pg.PoolClient, evidence: EvidenceDraft, seq: number): Promise<void> {
  const record: EvidenceRecord = { ...evidence, seq };
  const tenantId = record.tenant_id;

  // Locking the head row lets one writer per tenant through at a time, which
  // is what keeps the chain a chain. It is the last lock every writer takes.
  const lock = `SELECT size, last_entry, peaks FROM glejt_ledger_heads WHERE tenant_id = $1 FOR UPDATE`;
  let head = (await db.query<HeadRow>(lock, [tenantId])).rows[0];
  if (head === undefined) {
    await db.query(
      `INSERT INTO glejt_ledger_heads (tenant_id, size, last_entry, peaks, root_hash)
       VALUES ($1, 0, NULL, '[]', $2)
       ON CONFLICT DO NOTHING`,
      [tenantId, EMPTY_ROOT],
    );
    head = (await db.query<HeadRow>(lock, [tenantId])).rows[0];
    if (head === undefined) throw new Error(`Could not start a ledger for tenant ${tenantId}`);
  }

  const previous =
    head.last_entry === null ? undefined : (JSON.parse(head.last_entry) as LedgerEntry);
  const salt = newSalt();
  const entry = nextEntry(previous, {
    tenant_id: tenantId,
    type: record.type,
    ts: record.ts,
    record_id: record.record_id,
    record_hash: hashRecord(record, salt),
  });
  const tree = MerkleAccumulator.restore(Number(head.size), JSON.parse(head.peaks) as string[]);
  tree.add(Buffer.from(hashEntry(entry), "hex"));
  const rootHash = tree.root().toString("hex");
  const entryText = JSON.stringify(entry);

  await db.query(
    `INSERT INTO glejt_ledger
       (tenant_id, seq, entry, root_hash, execution_id, evidence_seq, record_id, salt, record)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      tenantId,
      entry.seq,
      entryText,
      rootHash,
      record.execution_id,
      seq,
      record.record_id,
      salt,
      JSON.stringify(record),
    ],
  );
  await db.query(
    `UPDATE glejt_ledger_heads SET size = $2, last_entry = $3, peaks = $4, root_hash = $5
      WHERE tenant_id = $1`,
    [tenantId, entry.seq, entryText, JSON.stringify(tree.peaks()), rootHash],
  );
}

interface HeadRow {
  /** `bigint` columns arrive as text. */
  size: string;
  last_entry: string | null;
  peaks: string;
}

/**
 * Keys are stored as hashes: any text is safe to store that way, and a very
 * long key cannot outgrow what an index accepts.
 */
function keyHash(ref: IdempotencyRef): string {
  return sha256Hex(ref.key);
}

function codeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function assertSameExecution(tenantId: string, executionId: string, evidence: EvidenceDraft): void {
  if (evidence.tenant_id !== tenantId || evidence.execution_id !== executionId) {
    throw new Error("Evidence does not belong to this execution");
  }
}
