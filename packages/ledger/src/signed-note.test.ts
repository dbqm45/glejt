import { describe, expect, it } from "vitest";
import {
  createEd25519Signer,
  ed25519KeyId,
  formatVerifierKey,
  generateEd25519KeyPair,
  NoteError,
  parseNote,
  parseVerifierKey,
  signNote,
  verifyNote,
} from "./signed-note.js";
import { newKey } from "./testing/build.js";

// The worked example from the C2SP signed-note specification.
const SPEC_VKEY = "example.com/foo+530d903a+AekyeRrm56hApGFkyQR4ZCbV54Id2LKaANYcrnKv3U2k";
const SPEC_NOTE =
  "This is an example message.\n\n\u2014 example.com/foo Uw2QOkn8srV1yJGh2VYRlL1Tnagv1YEq6TfXppzi2ONncAlTgK7Ztg1ERYNZXsYjOBH3mFXmRKuwHjG1Yu72IneyaQM=\n";

describe("signed notes", () => {
  it("verifies the example from the specification", () => {
    const verifier = parseVerifierKey(SPEC_VKEY);

    const note = verifyNote(SPEC_NOTE, verifier);

    expect(verifier.keyName).toBe("example.com/foo");
    expect(note.text).toBe("This is an example message.\n");
    expect(note.signatures).toHaveLength(1);
    expect(note.signatures[0]?.keyId).toBe(0x530d903a);
  });

  it("rejects the specification's example once a single character changes", () => {
    const verifier = parseVerifierKey(SPEC_VKEY);

    expect(() =>
      verifyNote(SPEC_NOTE.replace("example message", "exampel message"), verifier),
    ).toThrow("The signature by example.com/foo is not valid");
  });

  it("round-trips a verifier key", () => {
    const { keyName, publicKey } = parseVerifierKey(SPEC_VKEY);

    expect(formatVerifierKey(keyName, publicKey)).toBe(SPEC_VKEY);
  });

  it("signs a note that then verifies with the matching public key", async () => {
    const { signer, publicKey } = newKey();

    const note = await signNote("first line\n\nthird line\n", "example.com/log", signer);

    expect(note.startsWith("first line\n\nthird line\n\n\u2014 example.com/log ")).toBe(true);
    expect(verifyNote(note, { keyName: "example.com/log", publicKey }).text).toBe(
      "first line\n\nthird line\n",
    );
  });

  it("rejects a note signed by a different key or under a different name", async () => {
    const { signer, publicKey } = newKey();
    const note = await signNote("hello\n", "example.com/log", signer);

    expect(() =>
      verifyNote(note, { keyName: "example.com/log", publicKey: newKey().publicKey }),
    ).toThrow("The note is not signed by example.com/log");
    expect(() => verifyNote(note, { keyName: "example.com/other", publicKey })).toThrow(
      "The note is not signed by example.com/other",
    );
  });

  it("rejects a forged signature that claims the right key name and id", async () => {
    const { signer, publicKey } = newKey();
    const note = await signNote("hello\n", "example.com/log", signer);
    const id = Buffer.alloc(4);
    id.writeUInt32BE(ed25519KeyId("example.com/log", publicKey));
    const forged = Buffer.concat([id, Buffer.alloc(64, 7)]).toString("base64");
    const line = note.slice(note.lastIndexOf("\u2014"));

    expect(() =>
      verifyNote(note.replace(line, `\u2014 example.com/log ${forged}\n`), {
        keyName: "example.com/log",
        publicKey,
      }),
    ).toThrow("is not valid");
  });

  it("ignores signatures by keys it does not know, such as a witness", async () => {
    const { signer, publicKey } = newKey();
    const note = await signNote("hello\n", "example.com/log", signer);
    const witness = await signNote("hello\n", "witness.example/w1", newKey().signer);
    const cosigned = note + witness.slice(witness.lastIndexOf("\u2014"));

    const parsed = verifyNote(cosigned, { keyName: "example.com/log", publicKey });

    expect(parsed.signatures.map((item) => item.keyName)).toEqual([
      "example.com/log",
      "witness.example/w1",
    ]);
  });

  it("ignores a signature that shares our key id but not our key name", async () => {
    const { signer, publicKey } = newKey();
    const note = await signNote("hello\n", "example.com/log", signer);
    const id = Buffer.alloc(4);
    id.writeUInt32BE(ed25519KeyId("example.com/log", publicKey));
    const stranger = Buffer.concat([id, Buffer.alloc(64, 7)]).toString("base64");

    const parsed = verifyNote(`${note}\u2014 stranger.example/k ${stranger}\n`, {
      keyName: "example.com/log",
      publicKey,
    });

    expect(parsed.signatures).toHaveLength(2);
  });

  it("rejects two signatures from the same key", async () => {
    const { signer } = newKey();
    const note = await signNote("hello\n", "example.com/log", signer);
    const line = note.slice(note.lastIndexOf("\u2014"));

    expect(() => parseNote(note + line)).toThrow("two signatures from the same key");
  });

  it.each<[name: string, note: string]>([
    ["no signature block", "hello\n"],
    ["no blank line before the signatures", "hello\n\u2014 example.com/log AAAAAAAA\n"],
    ["a missing final newline", "hello\n\n\u2014 example.com/log AAAAAAAA"],
    ["no text at all", "\n\u2014 example.com/log AAAAAAAA\n"],
    ["a signature line without the dash", "hello\n\nexample.com/log AAAAAAAA\n"],
    ["a signature line with an extra field", "hello\n\n\u2014 example.com/log AAAAAAAA extra\n"],
    ["a key name with a plus sign", "hello\n\n\u2014 example.com/a+b AAAAAAAA\n"],
    ["a signature that is only a key id", "hello\n\n\u2014 example.com/log AAAAAA==\n"],
    ["base64 without padding", "hello\n\n\u2014 example.com/log AAAAAAA\n"],
    ["non-canonical base64", "hello\n\n\u2014 example.com/log AAAAAAB=\n"],
    ["a carriage return", "hello\r\n\n\u2014 example.com/log AAAAAAAA\n"],
    ["a NUL character", "hel\u0000lo\n\n\u2014 example.com/log AAAAAAAA\n"],
    ["a lone surrogate", "hel\ud800lo\n\n\u2014 example.com/log AAAAAAAA\n"],
  ])("rejects a note with %s", (_name, note) => {
    expect(() => parseNote(note)).toThrow(NoteError);
  });

  it("refuses to sign text that could not be parsed back", async () => {
    const { signer } = newKey();

    await expect(signNote("no newline", "example.com/log", signer)).rejects.toThrow(NoteError);
    await expect(signNote("tab\there\n", "example.com/log", signer)).rejects.toThrow(NoteError);
    await expect(signNote("hello\n", "two words", signer)).rejects.toThrow(NoteError);
    await expect(signNote("hello\n", "", signer)).rejects.toThrow(NoteError);
  });

  it.each([
    "example.com/foo",
    "example.com/foo+530d903a",
    "example.com/foo+530d903b+AekyeRrm56hApGFkyQR4ZCbV54Id2LKaANYcrnKv3U2k",
    "example.com/bar+530d903a+AekyeRrm56hApGFkyQR4ZCbV54Id2LKaANYcrnKv3U2k",
    "example.com/foo+530d903a+AukyeRrm56hApGFkyQR4ZCbV54Id2LKaANYcrnKv3U2k",
    "example.com/foo+530d903a+AekyeRrm56hApGFkyQR4ZCbV54Id2LKaANYcrnKv",
  ])("rejects the verifier key %s", (verifierKey) => {
    expect(() => parseVerifierKey(verifierKey)).toThrow(NoteError);
  });

  it("generates key pairs whose halves belong together", async () => {
    const pair = generateEd25519KeyPair();
    const signer = createEd25519Signer(pair.privateKeyPem);

    expect(Buffer.from(signer.publicKey).toString("base64")).toBe(pair.publicKey);
    expect(pair.privateKeyPem).toContain("BEGIN PRIVATE KEY");
    const note = await signNote("hello\n", "k", signer);
    expect(() => verifyNote(note, { keyName: "k", publicKey: signer.publicKey })).not.toThrow();
  });

  it("accepts only Ed25519 private keys", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });

    expect(() => createEd25519Signer(rsa.privateKey)).toThrow("Ed25519 private key is required");
    expect(() => createEd25519Signer(rsa.publicKey)).toThrow("Ed25519 private key is required");
  });
});
