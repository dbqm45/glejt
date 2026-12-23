import { describe, expect, it } from "vitest";
import { ledgerOrigin, signCheckpoint, verifyCheckpoint } from "./checkpoint.js";
import { NoteError, signNote } from "./signed-note.js";
import { newKey } from "./testing/build.js";

const ROOT = "0a".repeat(32);
const ROOT_BASE64 = Buffer.from(ROOT, "hex").toString("base64");

describe("checkpoints", () => {
  it("writes the three lines the transparency-log format prescribes", async () => {
    const { signer } = newKey();

    const note = await signCheckpoint(
      { origin: "ledger.example.com/glejt/shop_1", size: 42, rootHash: ROOT },
      signer,
    );

    const [text, signatures] = note.split("\n\n");
    expect(text).toBe(`ledger.example.com/glejt/shop_1\n42\n${ROOT_BASE64}`);
    expect(signatures).toMatch(/^\u2014 ledger\.example\.com\/glejt\/shop_1 [A-Za-z0-9+/]+=*\n$/);
  });

  it("returns exactly what was signed", async () => {
    const { signer, publicKey } = newKey();
    const checkpoint = { origin: "ledger.example.com/glejt/shop_1", size: 0, rootHash: ROOT };

    const note = await signCheckpoint(checkpoint, signer);

    expect(verifyCheckpoint(note, publicKey)).toEqual(checkpoint);
  });

  it("rejects a checkpoint whose size or root was edited after signing", async () => {
    const { signer, publicKey } = newKey();
    const note = await signCheckpoint(
      { origin: "a.example/l/t", size: 42, rootHash: ROOT },
      signer,
    );

    expect(() => verifyCheckpoint(note.replace("\n42\n", "\n41\n"), publicKey)).toThrow(NoteError);
    expect(() =>
      verifyCheckpoint(note.replace("a.example/l/t\n", "a.example/l/u\n"), publicKey),
    ).toThrow(NoteError);
  });

  it("rejects a checkpoint signed by another key", async () => {
    const note = await signCheckpoint(
      { origin: "a.example/l/t", size: 1, rootHash: ROOT },
      newKey().signer,
    );

    expect(() => verifyCheckpoint(note, newKey().publicKey)).toThrow("not signed by a.example/l/t");
  });

  it.each<[name: string, text: string]>([
    ["only two lines", `a.example/l/t\n1\n`],
    ["an extension line", `a.example/l/t\n1\n${ROOT_BASE64}\nextra\n`],
    ["a size with a leading zero", `a.example/l/t\n01\n${ROOT_BASE64}\n`],
    ["a negative size", `a.example/l/t\n-1\n${ROOT_BASE64}\n`],
    ["a size that is not a number", `a.example/l/t\nten\n${ROOT_BASE64}\n`],
    ["a size too large to count", `a.example/l/t\n99999999999999999999\n${ROOT_BASE64}\n`],
    ["a root of the wrong length", `a.example/l/t\n1\n${Buffer.alloc(31).toString("base64")}\n`],
    ["a root that is not base64", `a.example/l/t\n1\nnot-base64!\n`],
  ])("rejects a validly signed note with %s", async (_name, text) => {
    const { signer, publicKey } = newKey();
    const note = await signNote(text, "a.example/l/t", signer);

    expect(() => verifyCheckpoint(note, publicKey)).toThrow(NoteError);
  });

  it("refuses to sign a size or root that makes no sense", () => {
    const { signer } = newKey();
    const base = { origin: "a.example/l/t", size: 1, rootHash: ROOT };

    expect(() => signCheckpoint({ ...base, size: -1 }, signer)).toThrow(TypeError);
    expect(() => signCheckpoint({ ...base, size: 1.5 }, signer)).toThrow(TypeError);
    expect(() => signCheckpoint({ ...base, rootHash: "abc" }, signer)).toThrow(TypeError);
    expect(() => signCheckpoint({ ...base, rootHash: ROOT.toUpperCase() }, signer)).toThrow(
      TypeError,
    );
  });

  it("names each tenant's ledger so that no two tenants can share a name", () => {
    expect(ledgerOrigin("ledger.example.com/glejt", "shop_1")).toBe(
      "ledger.example.com/glejt/shop_1",
    );
    expect(ledgerOrigin("l.example", "a/b")).toBe("l.example/a%2Fb");
    expect(ledgerOrigin("l.example", "a b+c\n")).toBe("l.example/a%20b%2Bc%0A");
    expect(ledgerOrigin("l.example/a", "b")).not.toBe(ledgerOrigin("l.example", "a/b"));
  });

  it("refuses an origin that could not be used as a key name", () => {
    for (const origin of ["", "two words", "a+b", "trailing/"]) {
      expect(() => ledgerOrigin(origin, "t")).toThrow(TypeError);
    }
    expect(() => ledgerOrigin("l.example", "")).toThrow(TypeError);
  });
});
