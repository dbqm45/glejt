import { describe, expect, it } from "vitest";
import type { EvidenceDraft, EvidenceType } from "./evidence.js";
import { MemoryStore } from "./memory-store.js";
import type { ExecutionRecord } from "./store.js";

const AT = "2026-12-23T10:00:00.000Z";

function execution(overrides: Partial<ExecutionRecord> = {}): ExecutionRecord {
  return {
    executionId: "ex_1",
    tenantId: "t1",
    subject: "user_1",
    agent: { id: "agent", version: "1" },
    capability: { name: "note.add", version: "1.0.0" },
    actionDigest: "digest_a",
    requestId: null,
    idempotencyKey: null,
    state: "proposed",
    input: { text: "hi" },
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

function evidence(record: ExecutionRecord, type: EvidenceType): EvidenceDraft {
  return {
    schema_version: 1,
    record_id: `${record.executionId}_${type}`,
    execution_id: record.executionId,
    type,
    ts: AT,
    tenant_id: record.tenantId,
    subject: record.subject,
    agent: record.agent,
    capability: record.capability,
    action_digest: record.actionDigest,
    params_hash: null,
    request_id: null,
    detail: {},
  };
}

async function create(store: MemoryStore, record: ExecutionRecord, key?: string) {
  return store.createExecution({
    execution: record,
    evidence: evidence(record, "proposed"),
    ...(key !== undefined && { idempotency: { capability: record.capability.name, key } }),
  });
}

async function move(
  store: MemoryStore,
  record: ExecutionRecord,
  from: ExecutionRecord["state"],
  to: ExecutionRecord["state"],
  settle?: { key: string; as: "succeeded" | "outcome_unknown" | "released" },
) {
  await store.transition(
    {
      tenantId: record.tenantId,
      executionId: record.executionId,
      from,
      to,
      at: AT,
      ...(settle !== undefined && {
        idempotency: { capability: record.capability.name, key: settle.key, settle: settle.as },
      }),
    },
    evidence(record, to),
  );
}

describe("MemoryStore", () => {
  it("stores an execution with its first evidence record", async () => {
    const store = new MemoryStore();
    const record = execution();

    await expect(create(store, record)).resolves.toEqual({ status: "created" });

    await expect(store.getExecution("t1", "ex_1")).resolves.toEqual(record);
    const records = await store.listEvidence("t1", "ex_1");
    expect(records.map((item) => [item.seq, item.type])).toEqual([[1, "proposed"]]);
  });

  it("does not show one tenant's executions to another", async () => {
    const store = new MemoryStore();
    await create(store, execution());

    await expect(store.getExecution("t2", "ex_1")).resolves.toBeUndefined();
    await expect(store.listEvidence("t2", "ex_1")).resolves.toEqual([]);
    await expect(move(store, execution({ tenantId: "t2" }), "proposed", "denied")).rejects.toThrow(
      /not found/,
    );
  });

  it("keeps tenants apart even when their ids contain the separator", async () => {
    const store = new MemoryStore();
    await create(store, execution({ tenantId: 'a","b', executionId: "c" }));

    await expect(store.getExecution("a", 'b","c')).resolves.toBeUndefined();
  });

  it("refuses a state change from a state the execution is not in", async () => {
    const store = new MemoryStore();
    const record = execution();
    await create(store, record);

    await expect(move(store, record, "authorized", "executing")).rejects.toThrow(/is proposed/);
    await expect(store.listEvidence("t1", "ex_1")).resolves.toHaveLength(1);
  });

  it("refuses a state change the state machine does not allow", async () => {
    const store = new MemoryStore();
    const record = execution();
    await create(store, record);

    await expect(move(store, record, "proposed", "executing")).rejects.toThrow(/not allowed/);
    await expect(move(store, record, "proposed", "succeeded")).rejects.toThrow(/not allowed/);
  });

  it("numbers evidence in the order it was written", async () => {
    const store = new MemoryStore();
    const record = execution();
    await create(store, record);
    await move(store, record, "proposed", "authorized");
    await move(store, record, "authorized", "executing");
    await store.appendEvidence(evidence(record, "duplicate_request"));

    const records = await store.listEvidence("t1", "ex_1");
    expect(records.map((item) => [item.seq, item.type])).toEqual([
      [1, "proposed"],
      [2, "authorized"],
      [3, "executing"],
      [4, "duplicate_request"],
    ]);
  });

  it("refuses evidence that belongs to another execution", async () => {
    const store = new MemoryStore();
    const record = execution();
    await create(store, record);

    await expect(
      store.transition(
        { tenantId: "t1", executionId: "ex_1", from: "proposed", to: "denied", at: AT },
        evidence(execution({ executionId: "ex_other" }), "denied"),
      ),
    ).rejects.toThrow(/does not belong/);
    await expect(
      store.appendEvidence(evidence(execution({ executionId: "nope" }), "denied")),
    ).rejects.toThrow(/not found/);
  });

  it("hands out copies, so callers cannot change what is stored", async () => {
    const store = new MemoryStore();
    await create(store, execution());

    const first = await store.getExecution("t1", "ex_1");
    (first as { state: string }).state = "succeeded";
    const [record] = await store.listEvidence("t1", "ex_1");
    (record as { type: string }).type = "authorized";

    await expect(store.getExecution("t1", "ex_1")).resolves.toMatchObject({ state: "proposed" });
    const records = await store.listEvidence("t1", "ex_1");
    expect(records[0]?.type).toBe("proposed");
  });

  describe("idempotency keys", () => {
    it("gives a key to the first execution and reports the holder to the next", async () => {
      const store = new MemoryStore();
      await expect(create(store, execution(), "k1")).resolves.toEqual({ status: "created" });

      await expect(create(store, execution({ executionId: "ex_2" }), "k1")).resolves.toEqual({
        status: "in_progress",
        executionId: "ex_1",
      });
      await expect(store.getExecution("t1", "ex_2")).resolves.toBeUndefined();
    });

    it("reports a replay once the holder has succeeded", async () => {
      const store = new MemoryStore();
      const record = execution();
      await create(store, record, "k1");
      await move(store, record, "proposed", "authorized");
      await move(store, record, "authorized", "executing");
      await move(store, record, "executing", "succeeded", { key: "k1", as: "succeeded" });

      await expect(create(store, execution({ executionId: "ex_2" }), "k1")).resolves.toEqual({
        status: "replay",
        executionId: "ex_1",
      });
    });

    it("reports a conflict when the same key is used for a different action", async () => {
      const store = new MemoryStore();
      await create(store, execution(), "k1");

      const other = execution({ executionId: "ex_2", actionDigest: "digest_b" });
      await expect(create(store, other, "k1")).resolves.toEqual({
        status: "conflict",
        executionId: "ex_1",
      });
    });

    it("frees a released key and keeps one whose outcome is unknown", async () => {
      const store = new MemoryStore();
      const first = execution();
      await create(store, first, "k1");
      await move(store, first, "proposed", "denied", { key: "k1", as: "released" });
      const second = execution({ executionId: "ex_2" });
      await expect(create(store, second, "k1")).resolves.toEqual({ status: "created" });

      await move(store, second, "proposed", "authorized");
      await move(store, second, "authorized", "executing");
      await move(store, second, "executing", "outcome_unknown", {
        key: "k1",
        as: "outcome_unknown",
      });
      await expect(create(store, execution({ executionId: "ex_3" }), "k1")).resolves.toEqual({
        status: "outcome_unknown",
        executionId: "ex_2",
      });
    });

    it("scopes keys to a tenant and a capability", async () => {
      const store = new MemoryStore();
      await create(store, execution(), "k1");

      const otherTenant = execution({ executionId: "ex_2", tenantId: "t2" });
      await expect(create(store, otherTenant, "k1")).resolves.toEqual({ status: "created" });
      const otherCapability = execution({
        executionId: "ex_3",
        capability: { name: "note.remove", version: "1.0.0" },
      });
      await expect(create(store, otherCapability, "k1")).resolves.toEqual({ status: "created" });
    });

    it("lets only the holder settle a key", async () => {
      const store = new MemoryStore();
      await create(store, execution(), "k1");
      const intruder = execution({ executionId: "ex_2" });
      await create(store, intruder);

      await expect(
        move(store, intruder, "proposed", "denied", { key: "k1", as: "released" }),
      ).rejects.toThrow(/does not hold/);
      await expect(store.getExecution("t1", "ex_2")).resolves.toMatchObject({ state: "proposed" });
    });
  });
});
