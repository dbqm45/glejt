import { StateConflictError, type EvidenceDraft, type ExecutionRecord } from "@glejt/core";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { storeSuite } from "../../core/src/testing/store-suite.js";
import { MIGRATIONS } from "./migrations.js";
import { PostgresStore } from "./postgres-store.js";
import { DATABASE_URL, databaseAvailable, testDatabase } from "./testing/database.js";

const AT = "2026-12-23T10:00:00.000Z";

function execution(executionId: string, overrides: Partial<ExecutionRecord> = {}): ExecutionRecord {
  return {
    executionId,
    tenantId: "t1",
    principal: { tenantId: "t1", subject: "user_1", verified: true, permissions: [] },
    agent: { id: "agent", version: "1", permissions: [] },
    capability: { name: "note.add", version: "1.0.0" },
    actionDigest: "digest_a",
    paramsHash: "params_a",
    requestId: null,
    idempotencyKey: null,
    state: "proposed",
    rev: 0,
    input: {},
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

function evidence(record: ExecutionRecord, type: EvidenceDraft["type"]): EvidenceDraft {
  return {
    schema_version: 1,
    record_id: `rec_${record.executionId}_${type}`,
    execution_id: record.executionId,
    type,
    ts: AT,
    tenant_id: record.tenantId,
    subject: record.principal.subject,
    agent: { id: record.agent.id, version: record.agent.version },
    capability: record.capability,
    action_digest: record.actionDigest,
    params_hash: record.paramsHash,
    request_id: null,
    detail: {},
  };
}

describe.skipIf(!databaseAvailable())("PostgreSQL store", () => {
  const database = testDatabase();

  storeSuite("postgres", database.makeStore, database.reopen);

  describe("postgres: several processes on one database", () => {
    it("gives an idempotency key to exactly one of them", async () => {
      await database.makeStore();
      const processes = await Promise.all(Array.from({ length: 4 }, () => database.reopen()));

      const results = await Promise.all(
        processes.flatMap((store, process) =>
          Array.from({ length: 5 }, (_, index) => {
            const record = execution(`ex_${String(process)}_${String(index)}`);
            return store.createExecution({
              execution: record,
              evidence: evidence(record, "proposed"),
              idempotency: { capability: "note.add", key: "k1" },
            });
          }),
        ),
      );

      expect(results.filter((result) => result.status === "created")).toHaveLength(1);
      expect(results.filter((result) => result.status === "in_progress")).toHaveLength(19);
      const [first] = processes;
      await expect(first?.getLedgerHead("t1")).resolves.toMatchObject({ size: 1 });
    });

    it("lets exactly one of them change an execution", async () => {
      const store = await database.makeStore();
      const record = execution("ex_1");
      await store.createExecution({ execution: record, evidence: evidence(record, "proposed") });
      const processes = await Promise.all(Array.from({ length: 4 }, () => database.reopen()));

      const attempts = await Promise.allSettled(
        processes.map((process) =>
          process.transition(
            {
              tenantId: "t1",
              executionId: "ex_1",
              from: "proposed",
              to: "authorized",
              expectedRev: 0,
              at: AT,
            },
            evidence(record, "authorized"),
          ),
        ),
      );

      expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
      for (const attempt of attempts) {
        if (attempt.status === "rejected") {
          expect(attempt.reason).toBeInstanceOf(StateConflictError);
        }
      }
      await expect(store.listEvidence("t1", "ex_1")).resolves.toHaveLength(2);
    });

    it("keeps one ledger per tenant however many of them write", async () => {
      await database.makeStore();
      const processes = await Promise.all(Array.from({ length: 4 }, () => database.reopen()));

      await Promise.all(
        processes.flatMap((store, process) =>
          Array.from({ length: 10 }, (_, index) => {
            const record = execution(`ex_${String(process)}_${String(index)}`);
            return store.createExecution({
              execution: record,
              evidence: evidence(record, "proposed"),
            });
          }),
        ),
      );

      const [first] = processes;
      const ledger = await first?.exportLedger("t1");
      expect(ledger?.entries.map((entry) => entry.seq)).toEqual(
        Array.from({ length: 40 }, (_, index) => index + 1),
      );
      expect(new Set(ledger?.entries.map((entry) => entry.record_id)).size).toBe(40);
    });
  });

  describe("postgres: what a failed write leaves behind", () => {
    it("is nothing, when the evidence cannot be written", async () => {
      const store = await database.makeStore();
      const record = execution("ex_1");
      await store.createExecution({ execution: record, evidence: evidence(record, "proposed") });
      const pool = database.connect();
      // Evidence for this execution can no longer be stored.
      await pool.query(
        "ALTER TABLE glejt_ledger ADD CONSTRAINT broken CHECK (evidence_seq < 2) NOT VALID",
      );

      try {
        await expect(
          store.transition(
            {
              tenantId: "t1",
              executionId: "ex_1",
              from: "proposed",
              to: "denied",
              expectedRev: 0,
              at: AT,
            },
            evidence(record, "denied"),
          ),
        ).rejects.toThrow(/broken/);
        const other = execution("ex_2");
        await store.createExecution({ execution: other, evidence: evidence(other, "proposed") });
        await expect(store.appendEvidence(evidence(other, "duplicate_request"))).rejects.toThrow(
          /broken/,
        );
      } finally {
        await pool.query("ALTER TABLE glejt_ledger DROP CONSTRAINT broken");
      }

      // The state did not move without its evidence, and the ledger has no gap.
      await expect(store.getExecution("t1", "ex_1")).resolves.toMatchObject({
        state: "proposed",
        rev: 0,
      });
      await expect(store.listEvidence("t1", "ex_1")).resolves.toHaveLength(1);
      await expect(store.getLedgerHead("t1")).resolves.toMatchObject({ size: 2 });
      await store.appendEvidence(evidence(execution("ex_2"), "duplicate_request"));
      const ledger = await store.exportLedger("t1");
      expect(ledger.entries.map((entry) => entry.seq)).toEqual([1, 2, 3]);
    });

    it("is nothing, when the store itself gives up halfway", async () => {
      const store = await database.makeStore();
      const record = execution("ex_1");
      await store.createExecution({ execution: record, evidence: evidence(record, "proposed") });
      const pool = database.connect();
      const saved = await pool.query<{ peaks: string }>("SELECT peaks FROM glejt_ledger_heads");
      // The store cannot make sense of this and stops after its first write.
      await pool.query(`UPDATE glejt_ledger_heads SET peaks = '["damaged"]'`);

      await expect(store.appendEvidence(evidence(record, "duplicate_request"))).rejects.toThrow(
        /SHA-256/,
      );
      await pool.query("UPDATE glejt_ledger_heads SET peaks = $1", [saved.rows[0]?.peaks]);
      await store.appendEvidence(evidence(record, "duplicate_request"));

      // Had the first attempt left its half behind, the numbering would skip one.
      const records = await store.listEvidence("t1", "ex_1");
      expect(records.map((item) => item.seq)).toEqual([1, 2]);
    });

    it("is nothing, when the idempotency key is taken", async () => {
      const store = await database.makeStore();
      const first = execution("ex_1");
      const second = execution("ex_2");
      const idempotency = { capability: "note.add", key: "k1" };
      await store.createExecution({
        execution: first,
        evidence: evidence(first, "proposed"),
        idempotency,
      });

      await store.createExecution({
        execution: second,
        evidence: evidence(second, "proposed"),
        idempotency,
      });

      const pool = database.connect();
      const counted = await pool.query<{ executions: string; entries: string }>(
        `SELECT (SELECT count(*) FROM glejt_executions) AS executions,
                (SELECT count(*) FROM glejt_ledger) AS entries`,
      );
      expect(counted.rows[0]).toEqual({ executions: "1", entries: "1" });
    });
  });

  describe("postgres: storage", () => {
    it("accepts idempotency keys of any length and content", async () => {
      const store = await database.makeStore();
      const keys = ["k".repeat(100_000), "nul\u0000inside", "nul", "zażółć \u{1F600}"];

      for (const [index, key] of keys.entries()) {
        const record = execution(`ex_${String(index)}`, { idempotencyKey: key });
        await expect(
          store.createExecution({
            execution: record,
            evidence: evidence(record, "proposed"),
            idempotency: { capability: "note.add", key },
          }),
        ).resolves.toEqual({ status: "created" });
      }
      const again = execution("ex_again");
      await expect(
        store.createExecution({
          execution: again,
          evidence: evidence(again, "proposed"),
          idempotency: { capability: "note.add", key: "nul\u0000inside" },
        }),
      ).resolves.toEqual({ status: "in_progress", executionId: "ex_1" });
      await expect(store.getExecution("t1", "ex_1")).resolves.toMatchObject({
        idempotencyKey: "nul\u0000inside",
      });
    });

    it("keeps the running Merkle root equal to one computed from scratch", async () => {
      const store = await database.makeStore();
      const record = execution("ex_1");
      await store.createExecution({ execution: record, evidence: evidence(record, "proposed") });
      const pool = database.connect();

      for (let size = 2; size <= 20; size += 1) {
        await store.appendEvidence({
          ...evidence(record, "duplicate_request"),
          record_id: `rec_${String(size)}`,
        });
      }

      // Each row remembers the root of the ledger as it was after that row.
      const { merkleRoot, hashEntry } = await import("@glejt/ledger");
      const { entries } = await store.exportLedger("t1");
      const rows = await pool.query<{ root_hash: string }>(
        "SELECT root_hash FROM glejt_ledger WHERE tenant_id = 't1' ORDER BY seq",
      );
      for (const [index, row] of rows.rows.entries()) {
        const hashes = entries
          .slice(0, index + 1)
          .map((entry) => Buffer.from(hashEntry(entry), "hex"));
        expect(row.root_hash).toBe(merkleRoot(hashes).toString("hex"));
      }
      expect(rows.rows).toHaveLength(20);
    });
  });

  describe("postgres: setting up the database", () => {
    it("can be asked to migrate again, and by several processes at once", async () => {
      const store = await database.makeStore();
      const record = execution("ex_1");
      await store.createExecution({ execution: record, evidence: evidence(record, "proposed") });
      const processes = await Promise.all(Array.from({ length: 4 }, () => database.reopen()));

      await Promise.all(processes.map((process) => process.migrate()));

      await expect(store.getExecution("t1", "ex_1")).resolves.toBeDefined();
      const version = await database.connect().query("SELECT version FROM glejt_schema");
      expect(version.rows).toEqual([{ version: MIGRATIONS.length }]);
    });

    it("refuses a database made by a newer version", async () => {
      const store = await database.makeStore();
      const pool = database.connect();
      await pool.query("UPDATE glejt_schema SET version = version + 1");

      try {
        await expect(store.migrate()).rejects.toThrow(/newer than this version of Glejt/);
      } finally {
        await pool.query("UPDATE glejt_schema SET version = $1", [MIGRATIONS.length]);
      }
    });

    it("opens its own connections from a connection string and closes them", async () => {
      const url = new URL(DATABASE_URL ?? "");
      url.searchParams.set("options", `-c search_path=${database.schema}`);
      const store = new PostgresStore({ connectionString: url.toString() });

      await expect(store.getLedgerHead("nobody")).resolves.toMatchObject({ size: 0 });
      await store.close();
      await expect(store.getLedgerHead("nobody")).rejects.toThrow();
    });

    it("leaves a pool it was given open", async () => {
      const pool: pg.Pool = database.connect();
      const store = new PostgresStore({ pool });

      await store.close();

      await expect(pool.query("SELECT 1 AS one")).resolves.toMatchObject({ rows: [{ one: 1 }] });
    });
  });
});
