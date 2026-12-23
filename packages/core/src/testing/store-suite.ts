import {
  hashEntry,
  ledgerOrigin,
  merkleRoot,
  signCheckpoint,
  verifyLedger,
  createEd25519Signer,
  generateEd25519KeyPair,
} from "@glejt/ledger";
import { describe, expect, it } from "vitest";
import { StateConflictError } from "../errors.js";
import type { EvidenceDraft, EvidenceType } from "../evidence.js";
import type { ExecutionState } from "../state.js";
import type { ApprovalRequest, ExecutionRecord, Store } from "../store.js";

const AT = "2026-12-23T10:00:00.000Z";
const signer = createEd25519Signer(generateEd25519KeyPair().privateKeyPem);

function execution(overrides: Partial<ExecutionRecord> = {}): ExecutionRecord {
  const tenantId = overrides.tenantId ?? "t1";
  return {
    executionId: "ex_1",
    tenantId,
    principal: { tenantId, subject: "user_1", verified: true, permissions: ["note:write"] },
    agent: { id: "agent", version: "1", permissions: ["note:write"] },
    capability: { name: "note.add", version: "1.0.0" },
    actionDigest: "digest_a",
    paramsHash: "params_a",
    requestId: null,
    idempotencyKey: null,
    state: "proposed",
    rev: 0,
    input: { text: "hi" },
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

let recordIds = 0;

function evidence(record: ExecutionRecord, type: EvidenceType): EvidenceDraft {
  recordIds += 1;
  return {
    schema_version: 1,
    record_id: `rec_${String(recordIds)}`,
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

function create(store: Store, record: ExecutionRecord, key?: string) {
  return store.createExecution({
    execution: record,
    evidence: evidence(record, "proposed"),
    ...(key !== undefined && { idempotency: { capability: record.capability.name, key } }),
  });
}

interface MoveOptions {
  key?: string;
  settle?: "succeeded" | "outcome_unknown" | "released";
  at?: string;
  approval?: ApprovalRequest;
  deadlineAt?: string;
}

/** Moves an execution along a path of states, starting at revision 0. */
async function walk(
  store: Store,
  record: ExecutionRecord,
  path: readonly ExecutionState[],
  last: MoveOptions = {},
): Promise<void> {
  let from: ExecutionState = "proposed";
  for (const [index, to] of path.entries()) {
    const options = index === path.length - 1 ? last : {};
    await store.transition(
      {
        tenantId: record.tenantId,
        executionId: record.executionId,
        from,
        to,
        expectedRev: index,
        at: options.at ?? AT,
        ...(options.approval !== undefined && { approval: options.approval }),
        ...(options.deadlineAt !== undefined && { deadlineAt: options.deadlineAt }),
        ...(options.key !== undefined &&
          options.settle !== undefined && {
            idempotency: {
              capability: record.capability.name,
              key: options.key,
              settle: options.settle,
            },
          }),
      },
      evidence(record, to),
    );
    from = to;
  }
}

function approvalUntil(expiresAt: string): ApprovalRequest {
  return {
    requestId: "apr_1",
    approverPermission: "note:approve",
    expiresAt,
    policyDecisionId: "rec_policy",
  };
}

/**
 * What every store must do. `makeStore` returns an empty store each time it
 * is called; `reopen` returns a second handle on the same data, the way a
 * restarted process would see it.
 */
export function storeSuite(
  name: string,
  makeStore: () => Promise<Store>,
  reopen: (store: Store) => Promise<Store> = (store) => Promise.resolve(store),
): void {
  describe(`${name}: executions`, () => {
    it("stores an execution with its first evidence record", async () => {
      const store = await makeStore();
      const record = execution();

      await expect(create(store, record)).resolves.toEqual({ status: "created" });

      await expect(store.getExecution("t1", "ex_1")).resolves.toEqual(record);
      const records = await store.listEvidence("t1", "ex_1");
      expect(records.map((item) => [item.seq, item.type])).toEqual([[1, "proposed"]]);
    });

    it("refuses a second execution with the same id", async () => {
      const store = await makeStore();
      await create(store, execution());

      await expect(create(store, execution())).rejects.toThrow();
      await expect(store.listEvidence("t1", "ex_1")).resolves.toHaveLength(1);
    });

    it("does not show one tenant's executions to another", async () => {
      const store = await makeStore();
      await create(store, execution());

      await expect(store.getExecution("t2", "ex_1")).resolves.toBeUndefined();
      await expect(store.listEvidence("t2", "ex_1")).resolves.toEqual([]);
      await expect(walk(store, execution({ tenantId: "t2" }), ["denied"])).rejects.toThrow(
        /not found/,
      );
    });

    it("keeps tenants apart even when their ids contain separators", async () => {
      const store = await makeStore();
      await create(store, execution({ tenantId: 'a","b', executionId: "c" }));

      await expect(store.getExecution("a", 'b","c')).resolves.toBeUndefined();
      await expect(store.getExecution('a","b', "c")).resolves.toBeDefined();
    });

    it("keeps unusual text exactly as it was given", async () => {
      const store = await makeStore();
      const input = {
        text: 'zażółć gęślą jaźń \u{1F600} "quoted" \\ back\u0000slash\n\ttab',
        "key with space": [1, 2.5, -0, 1e21, true, null],
      };
      const record = execution({ tenantId: "tenant ' ; --", executionId: "ex/1?", input });

      await create(store, record);

      const stored = await (await reopen(store)).getExecution(record.tenantId, record.executionId);
      expect(stored).toEqual(record);
    });

    it("applies a change and counts it", async () => {
      const store = await makeStore();
      const record = execution();
      await create(store, record);

      await walk(store, record, ["authorized", "executing", "succeeded"], {
        at: "2026-12-23T11:00:00.000Z",
      });

      const stored = await store.getExecution("t1", "ex_1");
      expect(stored).toMatchObject({
        state: "succeeded",
        rev: 3,
        updatedAt: "2026-12-23T11:00:00.000Z",
      });
      expect(stored?.createdAt).toBe(AT);
    });

    it("stores what a change brings with it", async () => {
      const store = await makeStore();
      const record = execution();
      await create(store, record);
      const approval = approvalUntil("2026-12-23T12:00:00.000Z");

      await walk(store, record, ["awaiting_approval"], { approval });
      await store.transition(
        {
          tenantId: "t1",
          executionId: "ex_1",
          from: "awaiting_approval",
          to: "authorized",
          expectedRev: 1,
          at: AT,
        },
        evidence(record, "authorized"),
      );
      await store.transition(
        {
          tenantId: "t1",
          executionId: "ex_1",
          from: "authorized",
          to: "executing",
          expectedRev: 2,
          at: AT,
          deadlineAt: "2026-12-23T10:00:30.000Z",
        },
        evidence(record, "executing"),
      );
      await store.transition(
        {
          tenantId: "t1",
          executionId: "ex_1",
          from: "executing",
          to: "outcome_unknown",
          expectedRev: 3,
          at: AT,
          error: { code: "timeout", message: "too slow" },
        },
        evidence(record, "outcome_unknown"),
      );
      await store.transition(
        {
          tenantId: "t1",
          executionId: "ex_1",
          from: "outcome_unknown",
          to: "succeeded",
          expectedRev: 4,
          at: AT,
          output: { id: "n1" },
        },
        evidence(record, "succeeded"),
      );

      await expect((await reopen(store)).getExecution("t1", "ex_1")).resolves.toMatchObject({
        state: "succeeded",
        rev: 5,
        approval,
        deadlineAt: "2026-12-23T10:00:30.000Z",
        error: { code: "timeout", message: "too slow" },
        output: { id: "n1" },
      });
    });

    it("refuses a change from a state the execution is not in, and writes nothing", async () => {
      const store = await makeStore();
      const record = execution();
      await create(store, record);

      const attempt = store.transition(
        {
          tenantId: "t1",
          executionId: "ex_1",
          from: "authorized",
          to: "executing",
          expectedRev: 0,
          at: AT,
        },
        evidence(record, "executing"),
      );

      await expect(attempt).rejects.toThrow(StateConflictError);
      await expect(store.listEvidence("t1", "ex_1")).resolves.toHaveLength(1);
      await expect(store.getLedgerHead("t1")).resolves.toMatchObject({ size: 1 });
      await expect(store.getExecution("t1", "ex_1")).resolves.toMatchObject({
        state: "proposed",
        rev: 0,
      });
    });

    it("refuses a change based on an outdated revision", async () => {
      const store = await makeStore();
      const record = execution();
      await create(store, record);
      await walk(store, record, ["authorized", "executing"]);

      const retry = (expectedRev: number) =>
        store.transition(
          {
            tenantId: "t1",
            executionId: "ex_1",
            from: "executing",
            to: "executing",
            expectedRev,
            at: AT,
          },
          evidence(record, "executing"),
        );

      await expect(retry(1)).rejects.toThrow(StateConflictError);
      await expect(retry(2)).resolves.toBeUndefined();
      await expect(retry(2)).rejects.toThrow(StateConflictError);
      await expect(store.getExecution("t1", "ex_1")).resolves.toMatchObject({ rev: 3 });
    });

    it("lets exactly one of several simultaneous changes through", async () => {
      const store = await makeStore();
      const record = execution();
      await create(store, record);
      await walk(store, record, ["awaiting_approval"]);

      const attempts = await Promise.allSettled(
        (["authorized", "rejected", "expired", "authorized", "denied"] as const).map((to) =>
          store.transition(
            {
              tenantId: "t1",
              executionId: "ex_1",
              from: "awaiting_approval",
              to,
              expectedRev: 1,
              at: AT,
            },
            evidence(record, to),
          ),
        ),
      );

      expect(attempts.filter((item) => item.status === "fulfilled")).toHaveLength(1);
      for (const attempt of attempts) {
        if (attempt.status === "rejected")
          expect(attempt.reason).toBeInstanceOf(StateConflictError);
      }
      await expect(store.listEvidence("t1", "ex_1")).resolves.toHaveLength(3);
      await expect(store.getExecution("t1", "ex_1")).resolves.toMatchObject({ rev: 2 });
    });

    it("refuses a change the state machine does not allow", async () => {
      const store = await makeStore();
      const record = execution();
      await create(store, record);

      await expect(walk(store, record, ["executing"])).rejects.toThrow(/not allowed/);
      await expect(walk(store, record, ["succeeded"])).rejects.toThrow(/not allowed/);
      await expect(store.listEvidence("t1", "ex_1")).resolves.toHaveLength(1);
    });

    it("numbers evidence in the order it was written", async () => {
      const store = await makeStore();
      const record = execution();
      await create(store, record);
      await walk(store, record, ["authorized", "executing"]);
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
      const store = await makeStore();
      const record = execution();
      await create(store, record);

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
          evidence(execution({ executionId: "ex_other" }), "denied"),
        ),
      ).rejects.toThrow(/does not belong/);
      await expect(
        store.appendEvidence(evidence(execution({ executionId: "nope" }), "denied")),
      ).rejects.toThrow(/not found/);
      await expect(store.getExecution("t1", "ex_1")).resolves.toMatchObject({ state: "proposed" });
    });

    it("hands out copies, so callers cannot change what is stored", async () => {
      const store = await makeStore();
      await create(store, execution());

      const first = await store.getExecution("t1", "ex_1");
      (first as { state: string }).state = "succeeded";
      const [record] = await store.listEvidence("t1", "ex_1");
      (record as { type: string }).type = "authorized";

      await expect(store.getExecution("t1", "ex_1")).resolves.toMatchObject({ state: "proposed" });
      const records = await store.listEvidence("t1", "ex_1");
      expect(records[0]?.type).toBe("proposed");
    });
  });

  describe(`${name}: idempotency keys`, () => {
    it("gives a key to the first execution and reports the holder to the next", async () => {
      const store = await makeStore();
      await expect(create(store, execution(), "k1")).resolves.toEqual({ status: "created" });

      await expect(create(store, execution({ executionId: "ex_2" }), "k1")).resolves.toEqual({
        status: "in_progress",
        executionId: "ex_1",
      });
      await expect(store.getExecution("t1", "ex_2")).resolves.toBeUndefined();
      await expect(store.getLedgerHead("t1")).resolves.toMatchObject({ size: 1 });
    });

    it("gives a key to exactly one of several simultaneous requests", async () => {
      const store = await makeStore();

      const results = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          create(store, execution({ executionId: `ex_${String(index)}` }), "k1"),
        ),
      );

      const created = results.filter((result) => result.status === "created");
      expect(created).toHaveLength(1);
      expect(new Set(results.map((result) => result.status))).toEqual(
        new Set(["created", "in_progress"]),
      );
      await expect(store.getLedgerHead("t1")).resolves.toMatchObject({ size: 1 });
    });

    it("reports a replay once the holder has succeeded", async () => {
      const store = await makeStore();
      const record = execution();
      await create(store, record, "k1");
      await walk(store, record, ["authorized", "executing", "succeeded"], {
        key: "k1",
        settle: "succeeded",
      });

      const again = await reopen(store);
      await expect(create(again, execution({ executionId: "ex_2" }), "k1")).resolves.toEqual({
        status: "replay",
        executionId: "ex_1",
      });
    });

    it("reports a conflict when the same key is used for a different action", async () => {
      const store = await makeStore();
      await create(store, execution(), "k1");

      const other = execution({ executionId: "ex_2", actionDigest: "digest_b" });
      await expect(create(store, other, "k1")).resolves.toEqual({
        status: "conflict",
        executionId: "ex_1",
      });
    });

    it("frees a released key and keeps one whose outcome is unknown", async () => {
      const store = await makeStore();
      const first = execution();
      await create(store, first, "k1");
      await walk(store, first, ["denied"], { key: "k1", settle: "released" });
      const second = execution({ executionId: "ex_2" });
      await expect(create(store, second, "k1")).resolves.toEqual({ status: "created" });

      await walk(store, second, ["authorized", "executing", "outcome_unknown"], {
        key: "k1",
        settle: "outcome_unknown",
      });
      await expect(create(store, execution({ executionId: "ex_3" }), "k1")).resolves.toEqual({
        status: "outcome_unknown",
        executionId: "ex_2",
      });
    });

    it("scopes keys to a tenant and a capability", async () => {
      const store = await makeStore();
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
      const store = await makeStore();
      await create(store, execution(), "k1");
      const intruder = execution({ executionId: "ex_2" });
      await create(store, intruder);

      await expect(
        walk(store, intruder, ["denied"], { key: "k1", settle: "released" }),
      ).rejects.toThrow(/does not hold/);
      await expect(store.getExecution("t1", "ex_2")).resolves.toMatchObject({ state: "proposed" });
      await expect(create(store, execution({ executionId: "ex_3" }), "k1")).resolves.toMatchObject({
        status: "in_progress",
      });
    });
  });

  describe(`${name}: finding executions that need attention`, () => {
    it("lists a tenant's executions that wait for approval, oldest first", async () => {
      const store = await makeStore();
      const older = execution({ executionId: "ex_old", createdAt: "2026-12-23T09:00:00.000Z" });
      const newer = execution({ executionId: "ex_new", createdAt: "2026-12-23T09:30:00.000Z" });
      const other = execution({ executionId: "ex_other", tenantId: "t2" });
      const done = execution({ executionId: "ex_done" });
      for (const record of [newer, older, other, done]) await create(store, record);
      const approval = approvalUntil("2026-12-23T12:00:00.000Z");
      for (const record of [newer, older, other])
        await walk(store, record, ["awaiting_approval"], { approval });
      await walk(store, done, ["awaiting_approval", "rejected"]);

      const waiting = await store.listAwaitingApproval("t1");

      expect(waiting.map((record) => record.executionId)).toEqual(["ex_old", "ex_new"]);
      expect(waiting[0]?.approval).toEqual(approval);
    });

    it("lists approval requests that have run out of time, across tenants", async () => {
      const store = await makeStore();
      const due = execution({ executionId: "ex_due" });
      const later = execution({ executionId: "ex_later" });
      const foreign = execution({ executionId: "ex_foreign", tenantId: "t2" });
      for (const record of [due, later, foreign]) await create(store, record);
      await walk(store, due, ["awaiting_approval"], {
        approval: approvalUntil("2026-12-23T11:00:00.000Z"),
      });
      await walk(store, later, ["awaiting_approval"], {
        approval: approvalUntil("2026-12-23T13:00:00.000Z"),
      });
      await walk(store, foreign, ["awaiting_approval"], {
        approval: approvalUntil("2026-12-23T10:30:00.000Z"),
      });

      const expired = await store.listExpiredApprovals("2026-12-23T11:00:00.000Z", 10);

      expect(expired.map((record) => record.executionId).sort()).toEqual(["ex_due", "ex_foreign"]);
      await expect(store.listExpiredApprovals("2026-12-23T11:00:00.000Z", 1)).resolves.toHaveLength(
        1,
      );
      await expect(store.listExpiredApprovals("2026-12-23T10:00:00.000Z", 10)).resolves.toEqual([]);
    });

    it("lists executions that were left unfinished", async () => {
      const store = await makeStore();
      const running = execution({ executionId: "ex_running" });
      const fresh = execution({ executionId: "ex_fresh" });
      const authorized = execution({ executionId: "ex_authorized" });
      const finished = execution({ executionId: "ex_finished" });
      const undecided = execution({ executionId: "ex_undecided", tenantId: "t2" });
      const recent = execution({ executionId: "ex_recent", updatedAt: "2026-12-23T10:02:00.000Z" });
      for (const record of [running, fresh, authorized, finished, undecided, recent]) {
        await create(store, record);
      }
      await walk(store, running, ["authorized", "executing"], {
        deadlineAt: "2026-12-23T10:00:30.000Z",
      });
      await walk(store, fresh, ["authorized", "executing"], {
        deadlineAt: "2026-12-23T10:05:00.000Z",
      });
      await walk(store, authorized, ["authorized"], { at: "2026-12-23T10:00:10.000Z" });
      await walk(store, finished, ["authorized", "executing", "succeeded"]);

      const cutoff = "2026-12-23T10:01:00.000Z";
      const found = await store.listRecoverable({ deadlineBefore: cutoff, idleBefore: cutoff }, 10);
      const none = await store.listRecoverable({ deadlineBefore: AT, idleBefore: AT }, 10);

      expect(found.map((record) => record.executionId).sort()).toEqual([
        "ex_authorized",
        "ex_running",
        "ex_undecided",
      ]);
      expect(none).toEqual([]);
      await expect(
        store.listRecoverable({ deadlineBefore: cutoff, idleBefore: cutoff }, 1),
      ).resolves.toHaveLength(1);
    });
  });

  describe(`${name}: ledger`, () => {
    it("gives every evidence record an entry, chained per tenant", async () => {
      const store = await makeStore();
      const first = execution();
      const second = execution({ executionId: "ex_2" });
      const foreign = execution({ executionId: "ex_3", tenantId: "t2" });
      await create(store, first);
      await create(store, foreign);
      await create(store, second);
      await walk(store, first, ["authorized"]);
      await store.appendEvidence(evidence(second, "duplicate_request"));

      const ledger = await (await reopen(store)).exportLedger("t1");

      expect(ledger.entries.map((entry) => [entry.seq, entry.type])).toEqual([
        [1, "proposed"],
        [2, "proposed"],
        [3, "authorized"],
        [4, "duplicate_request"],
      ]);
      for (const [index, entry] of ledger.entries.entries()) {
        const previous = ledger.entries[index - 1];
        expect(entry.prev_hash).toBe(previous === undefined ? null : hashEntry(previous));
        expect(entry.tenant_id).toBe("t1");
      }
      expect(ledger.records).toHaveLength(4);
      expect(new Set(ledger.records.map((record) => record.salt)).size).toBe(4);
      expect((await store.exportLedger("t2")).entries.map((entry) => entry.seq)).toEqual([1]);
      await expect(store.exportLedger("nobody")).resolves.toMatchObject({
        tenant_id: "nobody",
        entries: [],
        records: [],
        checkpoints: [],
      });
    });

    it("reports the ledger's size and Merkle root", async () => {
      const store = await makeStore();
      await expect(store.getLedgerHead("t1")).resolves.toEqual({
        size: 0,
        rootHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        checkpointedSize: 0,
      });

      const record = execution();
      await create(store, record);
      await walk(store, record, ["authorized", "executing", "succeeded"]);
      for (let index = 0; index < 7; index += 1) {
        await store.appendEvidence(evidence(record, "duplicate_request"));
      }

      const head = await (await reopen(store)).getLedgerHead("t1");
      const { entries } = await store.exportLedger("t1");
      const expected = merkleRoot(entries.map((entry) => Buffer.from(hashEntry(entry), "hex")));
      expect(head).toEqual({ size: 11, rootHash: expected.toString("hex"), checkpointedSize: 0 });
    });

    it("keeps the chain intact under simultaneous writes", async () => {
      const store = await makeStore();
      const records = Array.from({ length: 12 }, (_, index) =>
        execution({ executionId: `ex_${String(index)}`, tenantId: index % 3 === 0 ? "t2" : "t1" }),
      );

      await Promise.all(records.map((record) => create(store, record)));
      await Promise.all(
        records.flatMap((record) => [
          walk(store, record, ["authorized"]),
          store.appendEvidence(evidence(record, "duplicate_request")),
        ]),
      );

      for (const tenantId of ["t1", "t2"]) {
        const ledger = await store.exportLedger(tenantId);
        expect(ledger.entries.map((entry) => entry.seq)).toEqual(
          ledger.entries.map((_, index) => index + 1),
        );
        for (const [index, entry] of ledger.entries.entries()) {
          const previous = ledger.entries[index - 1];
          expect(entry.prev_hash).toBe(previous === undefined ? null : hashEntry(previous));
        }
        expect(ledger.records).toHaveLength(ledger.entries.length);
      }
      expect((await store.exportLedger("t1")).entries).toHaveLength(24);
      for (const record of records) {
        const written = await store.listEvidence(record.tenantId, record.executionId);
        expect(written.map((item) => item.seq)).toEqual([1, 2, 3]);
      }
    });

    it("stores checkpoints that describe the ledger and refuses those that do not", async () => {
      const store = await makeStore();
      const record = execution();
      await create(store, record);
      await walk(store, record, ["authorized", "executing"]);
      const early = await store.getLedgerHead("t1");
      await walk2(store, record);
      const late = await store.getLedgerHead("t1");
      const origin = ledgerOrigin("ledger.example.com/glejt", "t1");
      const sign = (size: number, rootHash: string) =>
        signCheckpoint({ origin, size, rootHash }, signer);
      const earlyNote = await sign(early.size, early.rootHash);
      const lateNote = await sign(late.size, late.rootHash);

      await expect(
        store.saveCheckpoint("t1", { size: late.size, rootHash: "0".repeat(64), note: lateNote }),
      ).rejects.toThrow(/does not match the ledger at size 4/);
      await expect(
        store.saveCheckpoint("t1", { size: 5, rootHash: late.rootHash, note: lateNote }),
      ).rejects.toThrow(/no state of size 5/);
      await expect(
        store.saveCheckpoint("t2", { size: late.size, rootHash: late.rootHash, note: lateNote }),
      ).rejects.toThrow(/no state of size 4/);

      // Out of order and twice: the store keeps one of each, sorted by size.
      await store.saveCheckpoint("t1", {
        size: late.size,
        rootHash: late.rootHash,
        note: lateNote,
      });
      await store.saveCheckpoint("t1", {
        size: early.size,
        rootHash: early.rootHash,
        note: earlyNote,
      });
      await store.saveCheckpoint("t1", {
        size: early.size,
        rootHash: early.rootHash,
        note: earlyNote,
      });

      const again = await reopen(store);
      expect((await again.exportLedger("t1")).checkpoints).toEqual([earlyNote, lateNote]);
      await expect(again.getLedgerHead("t1")).resolves.toMatchObject({
        size: 4,
        checkpointedSize: 4,
      });
    });

    it("exports a ledger that the offline verifier accepts", async () => {
      const store = await makeStore();
      const record = execution();
      await create(store, record);
      await walk(store, record, ["authorized", "executing", "succeeded"]);
      const head = await store.getLedgerHead("t1");
      const origin = ledgerOrigin("ledger.example.com/glejt", "t1");
      const note = await signCheckpoint(
        { origin, size: head.size, rootHash: head.rootHash },
        signer,
      );
      await store.saveCheckpoint("t1", { size: head.size, rootHash: head.rootHash, note });

      const exported: unknown = JSON.parse(
        JSON.stringify(await (await reopen(store)).exportLedger("t1")),
      );
      const report = verifyLedger(exported, {
        publicKey: signer.publicKey,
        externalCheckpoints: [note],
      });

      expect(report).toMatchObject({
        ok: true,
        entries: 4,
        coveredEntries: 4,
        records: { verified: 4, erased: 0 },
        warnings: [],
      });
    });

    it("hands out copies of the export", async () => {
      const store = await makeStore();
      await create(store, execution());

      const exported = await store.exportLedger("t1");
      (exported.entries as unknown[]).length = 0;

      expect((await store.exportLedger("t1")).entries).toHaveLength(1);
    });
  });
}

/** Finishes an execution that `walk` left in `executing` at revision 2. */
async function walk2(store: Store, record: ExecutionRecord): Promise<void> {
  await store.transition(
    {
      tenantId: record.tenantId,
      executionId: record.executionId,
      from: "executing",
      to: "succeeded",
      expectedRev: 2,
      at: AT,
    },
    evidence(record, "succeeded"),
  );
}
