import {
  createEd25519Signer,
  generateEd25519KeyPair,
  hashEntry,
  ledgerOrigin,
  signCheckpoint,
  verifyCheckpoint,
  verifyLedger,
  type CheckpointSink,
  type PublishedCheckpoint,
} from "@glejt/ledger";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCheckpointer, type CheckpointerOptions } from "./checkpointer.js";
import { createKernel, type Proposal } from "./kernel.js";
import { MemoryStore } from "./memory-store.js";
import { anna, assistant, FakeShop, refundCapability, refundParams } from "./testing/refund.js";

const ORIGIN = "ledger.example.com/glejt";
const signer = createEd25519Signer(generateEd25519KeyPair().privateKeyPem);
const publicKey = signer.publicKey;

class MemorySink implements CheckpointSink {
  readonly name = "memory";
  readonly received: PublishedCheckpoint[] = [];
  failure: Error | undefined;

  publish(checkpoint: PublishedCheckpoint): Promise<void> {
    if (this.failure !== undefined) return Promise.reject(this.failure);
    this.received.push(checkpoint);
    return Promise.resolve();
  }
}

function setup(options: Partial<CheckpointerOptions> = {}) {
  const store = new MemoryStore();
  const sink = new MemorySink();
  const errors: Error[] = [];
  const checkpointer = createCheckpointer({
    store,
    signer,
    origin: ORIGIN,
    sinks: [sink],
    onError: (error) => errors.push(error),
    ...options,
  });
  const shop = new FakeShop();
  const kernel = createKernel({ store, checkpointer });
  kernel.register(refundCapability(shop), { params: refundParams });
  return { store, sink, errors, checkpointer, kernel, shop };
}

function refund(orderId: string, amount: number, overrides: Partial<Proposal> = {}): Proposal {
  return {
    capability: "refund.create",
    input: { orderId, amount },
    principal: anna,
    agent: assistant,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the ledger behind the kernel", () => {
  it("gets one entry per evidence record, chained in the order they were written", async () => {
    const { kernel, store } = setup();
    const first = await kernel.propose(refund("ord_1", 50));
    const second = await kernel.propose(refund("ord_missing", 50));

    const ledger = await store.exportLedger("shop_1");
    const evidence = [
      ...(await kernel.listEvidence("shop_1", first.executionId)),
      ...(await kernel.listEvidence("shop_1", second.executionId)),
    ];

    expect(ledger.entries.map((entry) => [entry.seq, entry.type])).toEqual([
      [1, "proposed"],
      [2, "authorized"],
      [3, "executing"],
      [4, "succeeded"],
      [5, "proposed"],
      [6, "denied"],
    ]);
    expect(ledger.entries.map((entry) => entry.record_id)).toEqual(
      evidence.map((record) => record.record_id),
    );
    expect(ledger.records.map((item) => item.record)).toEqual(evidence);
    for (const [index, entry] of ledger.entries.entries()) {
      const previous = ledger.entries[index - 1];
      expect(entry.prev_hash).toBe(previous === undefined ? null : hashEntry(previous));
    }
  });

  it("keeps a separate ledger for each tenant", async () => {
    const { kernel, store } = setup();
    await kernel.propose(refund("ord_1", 50));
    await kernel.propose(refund("ord_1", 60, { principal: { ...anna, tenantId: "shop_2" } }));

    const first = await store.exportLedger("shop_1");
    const second = await store.exportLedger("shop_2");

    expect(first.entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
    expect(second.entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
    expect(second.entries.every((entry) => entry.tenant_id === "shop_2")).toBe(true);
    expect(second.entries[0]?.prev_hash).toBeNull();
    await expect(store.exportLedger("shop_3")).resolves.toMatchObject({ entries: [], records: [] });
  });

  it("uses a fresh salt for every record", async () => {
    const { kernel, store } = setup();
    await kernel.propose(refund("ord_1", 50));

    const { records } = await store.exportLedger("shop_1");

    expect(new Set(records.map((record) => record.salt)).size).toBe(records.length);
  });
});

describe("scenario 10: a modified ledger entry", () => {
  it("passes untouched and is reported by the verifier once an entry is changed", async () => {
    const { kernel, store, checkpointer, sink } = setup();
    await kernel.propose(refund("ord_1", 50));
    await kernel.propose(refund("ord_3", 2_000));
    await checkpointer.close();
    const exported = await store.exportLedger("shop_1");
    const outside = sink.received.map((item) => item.note);

    const intact = verifyLedger(JSON.parse(JSON.stringify(exported)), {
      publicKey,
      externalCheckpoints: outside,
    });
    expect(intact).toMatchObject({
      ok: true,
      origin: "ledger.example.com/glejt/shop_1",
      entries: 6,
      coveredEntries: 6,
      records: { verified: 6, erased: 0 },
      warnings: [],
    });

    // Someone with database access turns the refused 2000 refund into a successful one.
    const tampered = JSON.parse(JSON.stringify(exported)) as { entries: { type: string }[] };
    (tampered.entries[5] as { type: string }).type = "succeeded";
    const report = verifyLedger(tampered, { publicKey, externalCheckpoints: outside });

    expect(report.ok).toBe(false);
    expect(report.problems.map((problem) => problem.code)).toEqual([
      "checkpoint_mismatch",
      "checkpoint_mismatch",
      "record_mismatch",
    ]);
  });

  it("reports a changed evidence record too", async () => {
    const { kernel, store, checkpointer } = setup();
    await kernel.propose(refund("ord_3", 2_000));
    await checkpointer.close();
    const exported = JSON.parse(JSON.stringify(await store.exportLedger("shop_1"))) as {
      records: { record: { detail: unknown } }[];
    };

    (exported.records[1] as { record: { detail: unknown } }).record.detail = {};
    const report = verifyLedger(exported, { publicKey });

    expect(report.problems.map((problem) => problem.code)).toEqual(["record_changed"]);
  });
});

describe("checkpoints", () => {
  it("signs the ledger's state, stores the checkpoint and hands a copy to the sink", async () => {
    const { kernel, store, checkpointer, sink } = setup();
    await kernel.propose(refund("ord_1", 50));

    const published = await checkpointer.checkpoint("shop_1");

    const head = await store.getLedgerHead("shop_1");
    expect(head).toMatchObject({ size: 4, checkpointedSize: 4 });
    expect(published).toMatchObject({
      schema_version: 1,
      origin: "ledger.example.com/glejt/shop_1",
      size: 4,
    });
    expect(verifyCheckpoint(published?.note ?? "", publicKey)).toEqual({
      origin: "ledger.example.com/glejt/shop_1",
      size: 4,
      rootHash: head.rootHash,
    });
    expect(sink.received).toEqual([published]);
    expect((await store.exportLedger("shop_1")).checkpoints).toEqual([published?.note]);
  });

  it("does nothing when the newest checkpoint already covers everything", async () => {
    const { kernel, checkpointer, sink } = setup();

    await expect(checkpointer.checkpoint("shop_1")).resolves.toBeUndefined();
    await kernel.propose(refund("ord_1", 50));
    await checkpointer.checkpoint("shop_1");
    await expect(checkpointer.checkpoint("shop_1")).resolves.toBeUndefined();

    expect(sink.received).toHaveLength(1);
  });

  it("signs as soon as enough entries are waiting", async () => {
    const { kernel, store, sink } = setup({ everyEntries: 6 });

    await kernel.propose(refund("ord_1", 50));
    expect(sink.received).toHaveLength(0);
    await kernel.propose(refund("ord_1", 60));

    expect(sink.received.map((item) => item.size)).toEqual([8]);
    await expect(store.getLedgerHead("shop_1")).resolves.toMatchObject({ checkpointedSize: 8 });
  });

  it("signs waiting entries after the maximum delay", async () => {
    vi.useFakeTimers();
    const { kernel, sink } = setup({ maxDelayMs: 5_000 });
    await kernel.propose(refund("ord_1", 50));
    await kernel.propose(refund("ord_1", 60, { principal: { ...anna, tenantId: "shop_2" } }));

    await vi.advanceTimersByTimeAsync(4_999);
    expect(sink.received).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);

    expect(sink.received.map((item) => item.origin).sort()).toEqual([
      "ledger.example.com/glejt/shop_1",
      "ledger.example.com/glejt/shop_2",
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("signs what is waiting when closed, and nothing after that", async () => {
    vi.useFakeTimers();
    const { kernel, checkpointer, sink } = setup();
    await kernel.propose(refund("ord_1", 50));

    await checkpointer.close();
    expect(sink.received.map((item) => item.size)).toEqual([4]);
    expect(vi.getTimerCount()).toBe(0);

    await kernel.propose(refund("ord_1", 60));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sink.received).toHaveLength(1);
  });

  it("does not fail the operation when a sink is down, and the next checkpoint covers the gap", async () => {
    const { kernel, store, checkpointer, sink, errors } = setup({ everyEntries: 1 });
    sink.failure = new Error("connection refused");

    const outcome = await kernel.propose(refund("ord_1", 50));

    expect(outcome.status).toBe("succeeded");
    expect(errors.map((error) => error.message)).toEqual([
      "Checkpoint 4 was not delivered to memory",
    ]);
    expect(errors[0]?.cause).toBe(sink.failure);
    await expect(store.getLedgerHead("shop_1")).resolves.toMatchObject({ checkpointedSize: 4 });

    sink.failure = undefined;
    await kernel.propose(refund("ord_1", 60));
    await checkpointer.close();
    const report = verifyLedger(await store.exportLedger("shop_1"), {
      publicKey,
      externalCheckpoints: sink.received.map((item) => item.note),
    });
    expect(report).toMatchObject({ ok: true, coveredEntries: 8, warnings: [] });
  });

  it("does not fail the operation when signing fails, and tries again later", async () => {
    vi.useFakeTimers();
    let broken = true;
    const flaky = {
      publicKey,
      sign: (message: Uint8Array) => {
        if (broken) throw new Error("key service unavailable");
        return signer.sign(message);
      },
    };
    const { kernel, sink, errors } = setup({ signer: flaky, everyEntries: 1, maxDelayMs: 1_000 });

    const outcome = await kernel.propose(refund("ord_1", 50));

    expect(outcome.status).toBe("succeeded");
    expect(errors.map((error) => error.message)).toEqual([
      "No checkpoint could be made for tenant shop_1",
    ]);
    expect(sink.received).toHaveLength(0);

    broken = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sink.received.map((item) => item.size)).toEqual([4]);
  });

  it("warns through the process by default", async () => {
    const store = new MemoryStore();
    const sink = new MemorySink();
    sink.failure = new Error("down");
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const checkpointer = createCheckpointer({ store, signer, origin: ORIGIN, sinks: [sink] });
    const kernel = createKernel({ store });
    kernel.register(refundCapability(new FakeShop()), { params: refundParams });
    await kernel.propose(refund("ord_1", 50));

    await checkpointer.checkpoint("shop_1");

    expect(warn).toHaveBeenCalledWith(
      "Checkpoint 4 was not delivered to memory",
      "GlejtCheckpointWarning",
    );
    warn.mockRestore();
  });

  it("refuses settings that make no sense", () => {
    const store = new MemoryStore();

    expect(() => createCheckpointer({ store, signer, origin: "two words" })).toThrow(TypeError);
    expect(() => createCheckpointer({ store, signer, origin: ORIGIN, everyEntries: 0 })).toThrow(
      TypeError,
    );
    expect(() => createCheckpointer({ store, signer, origin: ORIGIN, maxDelayMs: -1 })).toThrow(
      TypeError,
    );
  });
});

describe("storing checkpoints", () => {
  async function filled() {
    const { kernel, store } = setup();
    await kernel.propose(refund("ord_1", 50));
    const head = await store.getLedgerHead("shop_1");
    const origin = ledgerOrigin(ORIGIN, "shop_1");
    const note = await signCheckpoint({ origin, size: head.size, rootHash: head.rootHash }, signer);
    return { kernel, store, head, origin, note };
  }

  it("reports an empty ledger as size 0 with the root of an empty tree", async () => {
    await expect(new MemoryStore().getLedgerHead("nobody")).resolves.toEqual({
      size: 0,
      rootHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      checkpointedSize: 0,
    });
  });

  it("refuses a checkpoint that does not describe the ledger", async () => {
    const { store, head, note } = await filled();

    await expect(
      store.saveCheckpoint("shop_1", { size: head.size, rootHash: "0".repeat(64), note }),
    ).rejects.toThrow("does not match the ledger at size 4");
    await expect(
      store.saveCheckpoint("shop_1", { size: 5, rootHash: head.rootHash, note }),
    ).rejects.toThrow("no state of size 5");
    await expect(
      store.saveCheckpoint("shop_2", { size: head.size, rootHash: head.rootHash, note }),
    ).rejects.toThrow("no state of size 4");
  });

  it("keeps checkpoints in order of size and stores each size once", async () => {
    const { kernel, store, head, origin, note } = await filled();
    await kernel.propose(refund("ord_1", 60));
    const later = await store.getLedgerHead("shop_1");
    const laterNote = await signCheckpoint(
      { origin, size: later.size, rootHash: later.rootHash },
      signer,
    );

    await store.saveCheckpoint("shop_1", { size: 8, rootHash: later.rootHash, note: laterNote });
    await store.saveCheckpoint("shop_1", { size: 4, rootHash: head.rootHash, note });
    await store.saveCheckpoint("shop_1", { size: 4, rootHash: head.rootHash, note });

    expect((await store.exportLedger("shop_1")).checkpoints).toEqual([note, laterNote]);
    await expect(store.getLedgerHead("shop_1")).resolves.toMatchObject({ checkpointedSize: 8 });
  });

  it("hands out copies of the export", async () => {
    const { store } = await filled();

    const exported = await store.exportLedger("shop_1");
    (exported.entries as unknown[]).length = 0;

    expect((await store.exportLedger("shop_1")).entries).toHaveLength(4);
  });
});
