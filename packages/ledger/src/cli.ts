import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { decodeBase64, parseVerifierKey } from "./signed-note.js";
import { parseCheckpointFile } from "./sinks.js";
import { verifyLedger, type VerificationReport } from "./verify.js";

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly readFile: (path: string) => Promise<string>;
}

const USAGE = `Usage: glejt-verify <export.json> --key <public key> [options]

Checks a Glejt ledger export for entries that were changed, removed,
added or reordered. Works offline: it needs no database and no network.

Options:
  --key <key>            Public key of the ledger: 32 bytes in base64, or a
                         verifier key of the form name+id+base64.
  --key-file <path>      Read the public key from a file instead.
  --checkpoints <path>   Checkpoints kept outside the system (the file written
                         by the file sink). Catches a rewritten, re-signed ledger.
  --origin <name>        Require the ledger to have this origin.
  --strict               Treat warnings as failures.
  --json                 Print the full report as JSON.
  -h, --help             Show this help.

Exit status: 0 the ledger is intact, 1 a problem was found, 2 the check could not run.
`;

const defaultIo: CliIo = {
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  readFile: (path) => readFile(path, "utf8"),
};

/** Runs the verifier and returns the process exit status. */
export async function runCli(argv: readonly string[], io: CliIo = defaultIo): Promise<number> {
  let args;
  try {
    args = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        key: { type: "string" },
        "key-file": { type: "string" },
        checkpoints: { type: "string" },
        origin: { type: "string" },
        strict: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    return usageError(io, messageOf(error));
  }
  const { values, positionals } = args;
  if (values.help) {
    io.stdout(USAGE);
    return 0;
  }
  const [exportPath] = positionals;
  if (exportPath === undefined || positionals.length !== 1) {
    return usageError(io, "Name exactly one export file");
  }
  if ((values.key === undefined) === (values["key-file"] === undefined)) {
    return usageError(io, "Give the public key with either --key or --key-file");
  }

  let input: unknown;
  let publicKey: Uint8Array;
  let expectedOrigin = values.origin;
  let externalCheckpoints: string[] | undefined;
  try {
    const keyText = values.key ?? (await io.readFile(values["key-file"] ?? ""));
    const key = parsePublicKey(keyText.trim());
    publicKey = key.publicKey;
    if (key.keyName !== undefined) {
      if (expectedOrigin !== undefined && expectedOrigin !== key.keyName) {
        throw new Error("--origin and the name inside the verifier key differ");
      }
      expectedOrigin = key.keyName;
    }
    try {
      input = JSON.parse(await io.readFile(exportPath));
    } catch (error) {
      throw new Error(`Cannot read the export ${exportPath}: ${messageOf(error)}`, {
        cause: error,
      });
    }
    if (values.checkpoints !== undefined) {
      externalCheckpoints = parseCheckpointFile(await io.readFile(values.checkpoints));
    }
  } catch (error) {
    io.stderr(`glejt-verify: ${messageOf(error)}\n`);
    return 2;
  }

  const report = verifyLedger(input, {
    publicKey,
    ...(expectedOrigin !== undefined && { expectedOrigin }),
    ...(externalCheckpoints !== undefined && { externalCheckpoints }),
  });
  const failed = !report.ok || (values.strict && report.warnings.length > 0);

  io.stdout(values.json ? `${JSON.stringify(report, null, 2)}\n` : describe(report, failed));
  return failed ? 1 : 0;
}

function describe(report: VerificationReport, failed: boolean): string {
  const lines: string[] = [];
  if (report.tenantId !== null) {
    lines.push(
      `Ledger of tenant ${report.tenantId}${report.origin === null ? "" : ` (${report.origin})`}`,
      `  Entries:        ${String(report.entries)}`,
      `  Signed:         ${String(report.coveredEntries)} of ${String(report.entries)} entries are covered by a signed checkpoint`,
      `  Records:        ${String(report.records.verified)} checked, ${String(report.records.erased)} erased`,
      `  Checkpoints:    ${String(report.checkpoints.stored)} in the export, ${String(report.checkpoints.external)} from the outside copy`,
      "",
    );
  }

  if (report.problems.length > 0) {
    lines.push(`RESULT: FAILED. ${plural(report.problems.length, "problem")} found.`);
    report.problems.forEach((problem, index) => {
      lines.push(`  ${String(index + 1)}. ${problem.message}. [${problem.code}]`);
    });
  } else if (failed) {
    lines.push(
      "RESULT: FAILED. No tampering was found, but --strict does not accept the notes below.",
    );
  } else {
    lines.push(
      report.warnings.length > 0
        ? "RESULT: OK, with notes. No tampering was found in what could be checked."
        : "RESULT: OK. Nothing was changed, removed, added or reordered.",
    );
  }
  if (report.warnings.length > 0) {
    lines.push("", "Notes:");
    for (const warning of report.warnings) lines.push(`  - ${warning.message}. [${warning.code}]`);
  }
  return `${lines.join("\n")}\n`;
}

function parsePublicKey(text: string): { publicKey: Uint8Array; keyName?: string } {
  // A bare key is exactly 44 base64 characters; a verifier key is always longer.
  let bare: Uint8Array | undefined;
  try {
    bare = decodeBase64(text);
  } catch {
    bare = undefined;
  }
  if (bare?.length === 32) return { publicKey: bare };

  try {
    return parseVerifierKey(text);
  } catch (error) {
    throw new Error(
      `The public key must be 32 bytes in base64 or a verifier key (${messageOf(error)})`,
      { cause: error },
    );
  }
}

function usageError(io: CliIo, message: string): number {
  io.stderr(`glejt-verify: ${message}\n\n${USAGE}`);
  return 2;
}

function plural(count: number, word: string): string {
  return `${String(count)} ${word}${count === 1 ? "" : "s"}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
