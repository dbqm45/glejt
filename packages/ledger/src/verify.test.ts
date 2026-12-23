import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { hashRecord, type LedgerEntry } from "./entry.js";
import { buildExport, checkpointFor, newKey, relink } from "./testing/build.js";
import { verifyLedger, type LedgerExport, type VerificationReport } from "./verify.js";

const key = newKey();

/** A mutable copy, so a test can play the forger. */
function copy(ledger: LedgerExport) {
  return structuredClone(ledger) as {
    -readonly [K in keyof LedgerExport]: LedgerExport[K] extends readonly (infer T)[]
      ? { -readonly [F in keyof T]: T[F] }[]
      : LedgerExport[K];
  };
}

function codes(report: VerificationReport): string[] {
  return report.problems.map((problem) => problem.code);
}

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`No item at ${String(index)}`);
  return item;
}

describe("an untouched ledger", () => {
  it("passes, and the report says what was checked", async () => {
    const ledger = await buildExport(5, { signer: key.signer, checkpointsAt: [2, 5] });

    const report = verifyLedger(ledger, {
      publicKey: key.publicKey,
      externalCheckpoints: ledger.checkpoints,
    });

    expect(report).toEqual({
      ok: true,
      tenantId: "shop_1",
      origin: "ledger.example.com/glejt/shop_1",
      entries: 5,
      coveredEntries: 5,
      records: { verified: 5, erased: 0 },
      checkpoints: { stored: 2, external: 2 },
      problems: [],
      warnings: [],
    });
  });

  it("passes when empty", async () => {
    const ledger = await buildExport(0, { signer: key.signer, checkpointsAt: [] });

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(report.ok).toBe(true);
    expect(report.warnings.map((warning) => warning.code)).toEqual(["no_external_checkpoints"]);
  });

  it("notes entries that are newer than the last checkpoint", async () => {
    const ledger = await buildExport(5, { signer: key.signer, checkpointsAt: [3] });

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(report.ok).toBe(true);
    expect(report.coveredEntries).toBe(3);
    expect(report.warnings).toContainEqual({
      code: "entries_not_covered",
      seq: 4,
      message:
        "Entries 4 to 5 are newer than the last signed checkpoint and are not yet protected by a signature",
    });
  });

  it("notes that no outside copy was supplied", async () => {
    const ledger = await buildExport(2, { signer: key.signer });

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(report.ok).toBe(true);
    expect(report.warnings.map((warning) => warning.code)).toEqual(["no_external_checkpoints"]);
  });

  it("still passes after records were erased, and counts them", async () => {
    const ledger = copy(await buildExport(5, { signer: key.signer }));
    ledger.records = ledger.records.filter((record) => record.record_id !== "rec_2");

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(report.ok).toBe(true);
    expect(report.records).toEqual({ verified: 4, erased: 1 });
  });

  it("leaves nothing in an erased record's entry that could confirm a guess of its content", async () => {
    const ledger = await buildExport(1, { signer: key.signer });
    const stored = at(ledger.records, 0);
    const entry = at(ledger.entries, 0);

    // With the salt, the guess can be confirmed; without it, it cannot.
    expect(hashRecord(stored.record, stored.salt)).toBe(entry.record_hash);
    expect(hashRecord(stored.record, "")).not.toBe(entry.record_hash);
  });
});

describe("scenario 10: a modified ledger entry", () => {
  it("is reported", async () => {
    const ledger = copy(await buildExport(5, { signer: key.signer }));
    at(ledger.entries, 2).type = "succeeded";

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(report.ok).toBe(false);
    expect(report.problems).toContainEqual({
      code: "chain_broken",
      seq: 4,
      message: "Entry 4 does not link to entry 3: an entry was changed, removed or moved",
    });
    expect(codes(report)).toContain("checkpoint_mismatch");
  });
});

describe("tampering", () => {
  it("reports a removed entry", async () => {
    const ledger = copy(await buildExport(5, { signer: key.signer }));
    ledger.entries.splice(2, 1);

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(codes(report)).toEqual(
      expect.arrayContaining(["sequence_broken", "chain_broken", "entries_missing"]),
    );
  });

  it("reports two entries that swapped places", async () => {
    const ledger = copy(await buildExport(5, { signer: key.signer }));
    [ledger.entries[1], ledger.entries[3]] = [at(ledger.entries, 3), at(ledger.entries, 1)];

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(codes(report)).toEqual(expect.arrayContaining(["sequence_broken", "chain_broken"]));
  });

  it("reports a removed first entry", async () => {
    const ledger = copy(await buildExport(3, { signer: key.signer }));
    ledger.entries.shift();

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(report.problems).toContainEqual({
      code: "chain_broken",
      seq: 1,
      message: "Entry 1 claims to follow another entry: the start of the ledger was removed",
    });
  });

  it("reports entries removed from the end", async () => {
    const ledger = copy(await buildExport(5, { signer: key.signer }));
    ledger.entries.splice(3);
    ledger.records.splice(3);

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(report.problems).toEqual([
      {
        code: "entries_missing",
        message:
          "A checkpoint in the export covers 5 entries, but the export holds only 3: entries were removed from the end",
      },
    ]);
  });

  it("reports a changed record", async () => {
    const ledger = copy(await buildExport(3, { signer: key.signer }));
    at(ledger.records, 1).record = { ...(at(ledger.records, 1).record as object), detail: {} };

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(report.problems).toEqual([
      {
        code: "record_changed",
        seq: 2,
        message: "Record rec_2 (entry 2) is not the one the ledger recorded: it was changed",
      },
    ]);
  });

  it("reports a changed salt", async () => {
    const ledger = copy(await buildExport(3, { signer: key.signer }));
    at(ledger.records, 0).salt = Buffer.alloc(32, 9).toString("base64");

    expect(codes(verifyLedger(ledger, { publicKey: key.publicKey }))).toEqual(["record_changed"]);
  });

  it("reports a record nobody refers to, and one given twice", async () => {
    const ledger = copy(await buildExport(2, { signer: key.signer }));
    ledger.records.push({ record_id: "rec_extra", salt: "c2FsdA==", record: {} });
    ledger.records.push(at(ledger.records, 0));

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(report.problems.map((problem) => problem.message)).toEqual([
      "Record rec_1 appears more than once",
      "Record rec_extra is not referred to by any ledger entry",
    ]);
  });

  it("reports an entry whose record says something else about itself", async () => {
    // The forger keeps the hash right but describes the record differently in the entry.
    const ledger = copy(await buildExport(2, { signer: key.signer, checkpointsAt: [] }));
    at(ledger.entries, 1).type = "succeeded";
    ledger.entries = relink(ledger.entries);
    ledger.checkpoints = [await checkpointFor(ledger.entries, 2, key.signer)];

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(report.problems).toEqual([
      {
        code: "record_mismatch",
        seq: 2,
        message: 'Entry 2 and its record disagree on "type"',
      },
    ]);
  });

  it("reports an entry of another tenant", async () => {
    const ledger = copy(await buildExport(3, { signer: key.signer }));
    at(ledger.entries, 1).tenant_id = "shop_2";

    expect(codes(verifyLedger(ledger, { publicKey: key.publicKey }))).toContain("tenant_mismatch");
  });
});

describe("a forger who recomputes the chain", () => {
  async function forged() {
    const original = await buildExport(5, { signer: key.signer });
    const ledger = copy(original);
    // Entry 3 and its record are rewritten, then every later link is recomputed.
    const record = { ...(at(ledger.records, 2).record as object), detail: { amount: 9_999 } };
    at(ledger.records, 2).record = record;
    at(ledger.entries, 2).record_hash = hashRecord(record, at(ledger.records, 2).salt);
    ledger.entries = relink(ledger.entries);
    return { original, ledger };
  }

  it("is caught by the signed checkpoint", async () => {
    const { ledger } = await forged();

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(report.problems).toEqual([
      {
        code: "checkpoint_mismatch",
        message:
          "The first 5 entries do not match the checkpoint in the export that was signed for them: the ledger was changed after signing",
      },
    ]);
  });

  it("is caught when the checkpoints are stripped from the export", async () => {
    const { ledger } = await forged();
    ledger.checkpoints = [];

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(codes(report)).toEqual(["not_signed"]);
  });

  it("is caught when the forger signs with a key of their own", async () => {
    const { ledger } = await forged();
    ledger.checkpoints = [await checkpointFor(ledger.entries, 5, newKey().signer)];

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(codes(report)).toEqual(["checkpoint_invalid", "not_signed"]);
  });

  it("gets past the signature check with the stolen signing key, but not past an outside copy", async () => {
    const { original, ledger } = await forged();
    ledger.checkpoints = [await checkpointFor(ledger.entries, 5, key.signer)];

    const withoutCopy = verifyLedger(ledger, { publicKey: key.publicKey });
    const withCopy = verifyLedger(ledger, {
      publicKey: key.publicKey,
      externalCheckpoints: original.checkpoints,
    });

    expect(withoutCopy.ok).toBe(true);
    expect(withoutCopy.warnings.map((warning) => warning.code)).toEqual([
      "no_external_checkpoints",
    ]);
    expect(withCopy.ok).toBe(false);
    expect(withCopy.problems).toEqual([
      {
        code: "checkpoint_mismatch",
        message:
          "The first 5 entries do not match the checkpoint from the outside copy that was signed for them: the ledger was changed after signing",
      },
    ]);
  });

  it("cannot roll the ledger back to an older signed state when an outside copy exists", async () => {
    const original = await buildExport(5, { signer: key.signer, checkpointsAt: [3, 5] });
    const ledger = copy(original);
    ledger.entries.splice(3);
    ledger.records.splice(3);
    ledger.checkpoints.splice(1);

    const withoutCopy = verifyLedger(ledger, { publicKey: key.publicKey });
    const withCopy = verifyLedger(ledger, {
      publicKey: key.publicKey,
      externalCheckpoints: original.checkpoints,
    });

    expect(withoutCopy.ok).toBe(true);
    expect(codes(withCopy)).toEqual(["entries_missing"]);
  });
});

describe("checkpoints of the wrong ledger", () => {
  it("rejects another tenant's checkpoint, even though the same key signed it", async () => {
    const ledger = copy(await buildExport(3, { signer: key.signer }));
    const other = await buildExport(3, { signer: key.signer, tenantId: "shop_2" });
    ledger.checkpoints = [...other.checkpoints];

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(codes(report)).toEqual(["checkpoint_wrong_ledger", "not_signed"]);
  });

  it("rejects a whole export of another installation when the origin is pinned", async () => {
    const ledger = await buildExport(3, { signer: key.signer });

    const report = verifyLedger(ledger, {
      publicKey: key.publicKey,
      expectedOrigin: "other.example.com/glejt/shop_1",
    });

    expect(codes(report)).toEqual(["checkpoint_wrong_ledger", "not_signed"]);
    expect(report.origin).toBe("other.example.com/glejt/shop_1");
  });

  it("rejects a checkpoint that is not text a signer produced", async () => {
    const ledger = copy(await buildExport(2, { signer: key.signer }));
    ledger.checkpoints.push("not a checkpoint");

    const report = verifyLedger(ledger, { publicKey: key.publicKey });

    expect(report.problems).toEqual([
      expect.objectContaining({
        code: "checkpoint_invalid",
        message: expect.stringContaining("A checkpoint in the export is not valid") as string,
      }),
    ]);
    expect(report.coveredEntries).toBe(2);
  });
});

describe("malformed input", () => {
  it.each<[name: string, input: unknown, message: string]>([
    ["null", null, "The export is not a JSON object"],
    ["a list", [], "The export is not a JSON object"],
    ["some other JSON", { hello: "world" }, "This is not a Glejt ledger export"],
    [
      "a newer version",
      { format: "glejt-ledger-export", schema_version: 2 },
      "Unsupported export version 2; this tool reads version 1",
    ],
    [
      "no tenant",
      { format: "glejt-ledger-export", schema_version: 1 },
      "The export does not name its tenant",
    ],
    [
      "missing lists",
      { format: "glejt-ledger-export", schema_version: 1, tenant_id: "t" },
      "The export must contain the lists: entries, records and checkpoints",
    ],
  ])("reports %s instead of throwing", (_name, input, message) => {
    const report = verifyLedger(input, { publicKey: key.publicKey });

    expect(report.ok).toBe(false);
    expect(report.problems).toEqual([{ code: "invalid_export", message }]);
  });

  it("reports a malformed entry or record by its position", async () => {
    const ledger = await buildExport(3, { signer: key.signer });
    const [first, second, third] = ledger.entries as [LedgerEntry, LedgerEntry, LedgerEntry];
    const variants: [unknown, string][] = [
      [{ ...ledger, entries: [first, { ...second, extra: 1 }, third] }, "Entry at position 2"],
      [{ ...ledger, entries: [first, second, { ...third, seq: "3" }] }, "Entry at position 3"],
      [{ ...ledger, entries: [{ ...first, record_hash: "abc" }] }, "Entry at position 1"],
      [{ ...ledger, entries: [null] }, "Entry at position 1"],
      [{ ...ledger, records: [{ record_id: "r", salt: "" }] }, "Record at position 1"],
      [{ ...ledger, checkpoints: [1] }, "Every checkpoint must be a piece of text"],
    ];

    for (const [input, start] of variants) {
      const report = verifyLedger(input, { publicKey: key.publicKey });
      expect(report.problems[0]?.code).toBe("invalid_export");
      expect(report.problems[0]?.message.startsWith(start)).toBe(true);
    }
  });

  it("never throws and never passes arbitrary JSON", async () => {
    await fc.assert(
      fc.property(fc.jsonValue(), (input) => {
        expect(verifyLedger(input, { publicKey: key.publicKey }).ok).toBe(false);
      }),
    );
  });

  it("never throws on an export with arbitrary values in place of its parts", async () => {
    const ledger = await buildExport(3, { signer: key.signer });

    await fc.assert(
      fc.property(
        fc.constantFrom("entries", "records", "checkpoints", "tenant_id"),
        fc.jsonValue(),
        (part, value) => {
          const report = verifyLedger({ ...ledger, [part]: value }, { publicKey: key.publicKey });
          expect(typeof report.ok).toBe("boolean");
        },
      ),
    );
  });
});

describe("any change to a signed ledger is detected", () => {
  const FIELDS = [
    "seq",
    "tenant_id",
    "type",
    "ts",
    "record_id",
    "record_hash",
    "prev_hash",
  ] as const;

  const change = fc.oneof(
    fc.record({ kind: fc.constant("remove" as const), a: fc.nat() }),
    fc.record({ kind: fc.constant("duplicate" as const), a: fc.nat() }),
    fc.record({ kind: fc.constant("swap" as const), a: fc.nat(), b: fc.nat() }),
    fc.record({
      kind: fc.constant("edit" as const),
      a: fc.nat(),
      field: fc.constantFrom(...FIELDS),
    }),
    fc.record({ kind: fc.constant("edit_record" as const), a: fc.nat() }),
    fc.record({ kind: fc.constant("truncate" as const), a: fc.nat() }),
  );

  it("whether or not the forger repairs the chain afterwards", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 12 }),
        change,
        fc.boolean(),
        async (size, step, repair) => {
          const original = await buildExport(size, { signer: key.signer });
          const ledger = copy(original);
          const a = step.a % size;

          switch (step.kind) {
            case "remove":
              ledger.entries.splice(a, 1);
              break;
            case "duplicate":
              ledger.entries.splice(a, 0, at(ledger.entries, a));
              break;
            case "swap": {
              const b = (a + 1 + (step.b % (size - 1))) % size;
              [ledger.entries[a], ledger.entries[b]] = [
                at(ledger.entries, b),
                at(ledger.entries, a),
              ];
              break;
            }
            case "edit": {
              const entry = at(ledger.entries, a);
              if (step.field === "seq") entry.seq += 1;
              else if (step.field === "record_hash" || step.field === "prev_hash") {
                entry[step.field] = "f".repeat(64);
              } else entry[step.field] = `${entry[step.field]}x`;
              break;
            }
            case "edit_record": {
              const stored = at(ledger.records, a);
              stored.record = { ...(stored.record as object), detail: { amount: -1 } };
              if (repair)
                at(ledger.entries, a).record_hash = hashRecord(stored.record, stored.salt);
              break;
            }
            case "truncate":
              ledger.entries.splice(Math.max(1, a));
              break;
          }
          if (repair) ledger.entries = relink(ledger.entries);
          // Repairing the links undoes an edit to a link or a number: nothing was changed then.
          fc.pre(JSON.stringify(ledger) !== JSON.stringify(original));

          const report = verifyLedger(ledger, {
            publicKey: key.publicKey,
            externalCheckpoints: original.checkpoints,
          });

          expect(report.ok).toBe(false);
        },
      ),
      { numRuns: 500 },
    );
  });
});
