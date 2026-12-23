import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalize } from "./canonical.js";
import { hashEntry, hashRecord, newSalt, nextEntry } from "./entry.js";

const FIELDS = {
  tenant_id: "shop_1",
  type: "proposed",
  ts: "2026-12-23T10:00:00.000Z",
  record_id: "rec_1",
  record_hash: "ab".repeat(32),
};

describe("ledger entries", () => {
  it("starts a ledger at 1 with no predecessor", () => {
    expect(nextEntry(undefined, FIELDS)).toEqual({
      schema_version: 1,
      ...FIELDS,
      seq: 1,
      prev_hash: null,
    });
  });

  it("links each entry to the one before it", () => {
    const first = nextEntry(undefined, FIELDS);
    const second = nextEntry(first, { ...FIELDS, record_id: "rec_2" });
    const third = nextEntry(second, { ...FIELDS, record_id: "rec_3" });

    expect([second.seq, third.seq]).toEqual([2, 3]);
    expect(second.prev_hash).toBe(hashEntry(first));
    expect(third.prev_hash).toBe(hashEntry(second));
  });

  it("refuses to mix tenants in one ledger", () => {
    const first = nextEntry(undefined, FIELDS);

    expect(() => nextEntry(first, { ...FIELDS, tenant_id: "shop_2" })).toThrow("one tenant only");
  });

  it("hashes an entry as an RFC 6962 leaf over its canonical JSON", () => {
    const entry = nextEntry(undefined, FIELDS);
    const expected = createHash("sha256")
      .update(Uint8Array.of(0))
      .update(canonicalize(entry), "utf8")
      .digest("hex");

    expect(hashEntry(entry)).toBe(expected);
  });

  it("gives a different entry hash when any field differs", () => {
    const entry = nextEntry(undefined, FIELDS);
    const variants = [
      { ...entry, seq: 2 },
      { ...entry, tenant_id: "shop_2" },
      { ...entry, type: "denied" },
      { ...entry, ts: "2026-12-23T10:00:00.001Z" },
      { ...entry, record_id: "rec_2" },
      { ...entry, record_hash: "cd".repeat(32) },
      { ...entry, prev_hash: "ef".repeat(32) },
    ];

    const hashes = new Set([entry, ...variants].map(hashEntry));

    expect(hashes.size).toBe(variants.length + 1);
  });

  it("binds a record hash to both the record and its salt", () => {
    const record = { amount: 50, order: "ord_1" };
    const salt = newSalt();

    expect(hashRecord(record, salt)).toBe(hashRecord({ order: "ord_1", amount: 50 }, salt));
    expect(hashRecord(record, salt)).not.toBe(hashRecord({ ...record, amount: 51 }, salt));
    expect(hashRecord(record, salt)).not.toBe(hashRecord(record, newSalt()));
  });

  it("makes salts that are random and 32 bytes long", () => {
    const salts = new Set(Array.from({ length: 50 }, newSalt));

    expect(salts.size).toBe(50);
    expect(Buffer.from(newSalt(), "base64")).toHaveLength(32);
  });
});
