import { describe, expect, it } from "vitest";
import { runCli } from "./cli.js";
import { formatVerifierKey } from "./signed-note.js";
import { buildExport, newKey } from "./testing/build.js";

const key = newKey();
const publicKey = Buffer.from(key.publicKey).toString("base64");

async function run(argv: string[], files: Record<string, string> = {}) {
  let stdout = "";
  let stderr = "";
  const status = await runCli(argv, {
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
    readFile: (path) => {
      const content = files[path];
      return content === undefined
        ? Promise.reject(new Error(`ENOENT: no such file, open '${path}'`))
        : Promise.resolve(content);
    },
  });
  return { status, stdout, stderr };
}

async function files(size = 4, checkpointsAt = [2, 4]) {
  const ledger = await buildExport(size, { signer: key.signer, checkpointsAt });
  const outside = ledger.checkpoints
    .map((note) => JSON.stringify({ schema_version: 1, origin: "x", size: 0, note }))
    .join("\n");
  return { ledger, files: { "export.json": JSON.stringify(ledger), "outside.jsonl": outside } };
}

describe("glejt-verify", () => {
  it("reports an intact ledger in plain words and exits with 0", async () => {
    const input = await files();

    const result = await run(
      ["export.json", "--key", publicKey, "--checkpoints", "outside.jsonl"],
      input.files,
    );

    expect(result).toEqual({
      status: 0,
      stderr: "",
      stdout: [
        "Ledger of tenant shop_1 (ledger.example.com/glejt/shop_1)",
        "  Entries:        4",
        "  Signed:         4 of 4 entries are covered by a signed checkpoint",
        "  Records:        4 checked, 0 erased",
        "  Checkpoints:    2 in the export, 2 from the outside copy",
        "",
        "RESULT: OK. Nothing was changed, removed, added or reordered.",
        "",
      ].join("\n"),
    });
  });

  it("lists what it could not vouch for and still exits with 0", async () => {
    const input = await files(4, [2]);

    const result = await run(["export.json", "--key", publicKey], input.files);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "RESULT: OK, with notes. No tampering was found in what could be checked.",
    );
    expect(result.stdout).toContain("Notes:\n  - Entries 3 to 4 are newer than the last signed");
    expect(result.stdout).toContain("[no_external_checkpoints]");
  });

  it("fails on the same ledger when asked to be strict", async () => {
    const input = await files(4, [2]);

    const result = await run(["export.json", "--key", publicKey, "--strict"], input.files);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("RESULT: FAILED. No tampering was found, but --strict");
  });

  it("names each problem and exits with 1 when the ledger was changed", async () => {
    const input = await files();
    const ledger = structuredClone(input.ledger) as unknown as { entries: { type: string }[] };
    (ledger.entries[1] as { type: string }).type = "succeeded";

    const result = await run(["export.json", "--key", publicKey], {
      "export.json": JSON.stringify(ledger),
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("RESULT: FAILED. 4 problems found.");
    expect(result.stdout).toContain(
      "  1. Entry 3 does not link to entry 2: an entry was changed, removed or moved. [chain_broken]",
    );
  });

  it("prints the whole report as JSON on request", async () => {
    const input = await files();

    const result = await run(["export.json", "--key", publicKey, "--json"], input.files);

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, entries: 4, coveredEntries: 4 });
  });

  it("reads the key from a file and accepts a verifier key, which pins the origin", async () => {
    const input = await files();
    const right = formatVerifierKey("ledger.example.com/glejt/shop_1", key.publicKey);
    const wrong = formatVerifierKey("other.example.com/glejt/shop_1", key.publicKey);

    const ok = await run(["export.json", "--key-file", "key.txt"], {
      ...input.files,
      "key.txt": `${right}\n`,
    });
    const failed = await run(["export.json", "--key", wrong], input.files);

    expect(ok.status).toBe(0);
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain("[checkpoint_wrong_ledger]");
  });

  it("fails with a different key", async () => {
    const input = await files();
    const other = Buffer.from(newKey().publicKey).toString("base64");

    const result = await run(["export.json", "--key", other], input.files);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("[checkpoint_invalid]");
    expect(result.stdout).toContain("[not_signed]");
  });

  it("explains a file that is not an export", async () => {
    const result = await run(["export.json", "--key", publicKey], { "export.json": "{}" });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe(
      "RESULT: FAILED. 1 problem found.\n  1. This is not a Glejt ledger export. [invalid_export]\n",
    );
  });

  it.each<[name: string, argv: string[], message: string]>([
    ["no export file", ["--key", publicKey], "Name exactly one export file"],
    ["two export files", ["a.json", "b.json", "--key", publicKey], "Name exactly one export file"],
    ["no key", ["export.json"], "Give the public key with either --key or --key-file"],
    [
      "both kinds of key",
      ["export.json", "--key", publicKey, "--key-file", "k"],
      "Give the public key with either --key or --key-file",
    ],
    ["an unknown option", ["export.json", "--key", publicKey, "--fast"], "Unknown option '--fast'"],
  ])("exits with 2 and shows the usage for %s", async (_name, argv, message) => {
    const result = await run(argv);

    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`glejt-verify: ${message}`);
    expect(result.stderr).toContain("Usage: glejt-verify <export.json>");
  });

  it.each<[name: string, argv: string[], message: string]>([
    [
      "a missing export",
      ["missing.json", "--key", publicKey],
      "Cannot read the export missing.json",
    ],
    [
      "an export that is not JSON",
      ["bad.json", "--key", publicKey],
      "Cannot read the export bad.json",
    ],
    [
      "a key that is too short",
      ["export.json", "--key", "AAAA"],
      "The public key must be 32 bytes",
    ],
    [
      "a key that is not base64",
      ["export.json", "--key", "!!!"],
      "The public key must be 32 bytes",
    ],
    ["a missing key file", ["export.json", "--key-file", "nope"], "ENOENT"],
    [
      "a broken outside copy",
      ["export.json", "--key", publicKey, "--checkpoints", "bad.json"],
      "Line 1 of the checkpoint file is not JSON",
    ],
    [
      "an origin that contradicts the verifier key",
      [
        "export.json",
        "--origin",
        "a.example/x",
        "--key",
        formatVerifierKey("b.example/y", key.publicKey),
      ],
      "--origin and the name inside the verifier key differ",
    ],
  ])("exits with 2 for %s", async (_name, argv, message) => {
    const input = await files();

    const result = await run(argv, { ...input.files, "bad.json": "{oops" });

    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
  });

  it("shows the usage on --help", async () => {
    const result = await run(["--help"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: glejt-verify <export.json> --key <public key>");
    expect(result.stdout).toContain("Exit status: 0 the ledger is intact");
  });
});
