import { verifyCheckpoint, type Checkpoint } from "./checkpoint.js";
import { hashEntry, hashRecord, type LedgerEntry, type LedgerRecord } from "./entry.js";
import type { JsonValue } from "./canonical.js";
import { MerkleAccumulator } from "./merkle.js";

/** Everything an auditor needs to check one tenant's ledger, in one JSON document. */
export type LedgerExport = {
  readonly schema_version: 1;
  readonly format: "glejt-ledger-export";
  readonly tenant_id: string;
  readonly entries: readonly LedgerEntry[];
  /** Records the entries stand for. Records erased since then are simply absent. */
  readonly records: readonly LedgerRecord[];
  /** Signed checkpoints as stored by the system that produced the export. */
  readonly checkpoints: readonly string[];
};

export interface VerifyOptions {
  /** The 32-byte Ed25519 public key the ledger's checkpoints must be signed with. */
  readonly publicKey: Uint8Array;
  /**
   * Checkpoints kept outside the system that produced the export. They are
   * what exposes someone who rewrote the whole ledger and signed it again.
   */
  readonly externalCheckpoints?: readonly string[];
  /** If given, every checkpoint must be for this ledger. */
  readonly expectedOrigin?: string;
}

export type ProblemCode =
  | "invalid_export"
  | "sequence_broken"
  | "chain_broken"
  | "tenant_mismatch"
  | "record_changed"
  | "record_mismatch"
  | "record_unexpected"
  | "checkpoint_invalid"
  | "checkpoint_wrong_ledger"
  | "checkpoint_mismatch"
  | "entries_missing"
  | "not_signed";

export type WarningCode = "entries_not_covered" | "no_external_checkpoints";

export interface Finding<TCode extends string> {
  readonly code: TCode;
  /** A plain-language explanation. */
  readonly message: string;
  /** The ledger position the finding is about, when there is one. */
  readonly seq?: number;
}

export interface VerificationReport {
  /** True when no problem was found. Warnings do not make it false. */
  readonly ok: boolean;
  readonly tenantId: string | null;
  /** The ledger's origin as named by its checkpoints, if any were valid. */
  readonly origin: string | null;
  readonly entries: number;
  /** How many entries, counted from the start, a valid signed checkpoint covers. */
  readonly coveredEntries: number;
  readonly records: { readonly verified: number; readonly erased: number };
  readonly checkpoints: { readonly stored: number; readonly external: number };
  readonly problems: readonly Finding<ProblemCode>[];
  readonly warnings: readonly Finding<WarningCode>[];
}

/**
 * Checks a ledger export without any access to the system that produced it.
 *
 * It finds entries and records that were changed, removed, added or reordered,
 * and checkpoints that are forged or belong to a different ledger. The input
 * is treated as untrusted: a malformed export yields a report, never an exception.
 */
export function verifyLedger(input: unknown, options: VerifyOptions): VerificationReport {
  const problems: Finding<ProblemCode>[] = [];
  const warnings: Finding<WarningCode>[] = [];
  const external = options.externalCheckpoints ?? [];

  const shape = shapeProblem(input);
  if (shape !== undefined) {
    problems.push({ code: "invalid_export", message: shape });
    return {
      ok: false,
      tenantId: null,
      origin: null,
      entries: 0,
      coveredEntries: 0,
      records: { verified: 0, erased: 0 },
      checkpoints: { stored: 0, external: 0 },
      problems,
      warnings,
    };
  }
  const ledger = input as LedgerExport;

  // 1. Signatures. Only checkpoints signed by the expected key count for anything.
  const valid: { checkpoint: Checkpoint; source: "stored" | "external" }[] = [];
  const sources = [
    ...ledger.checkpoints.map((note) => ({ note, source: "stored" as const })),
    ...external.map((note) => ({ note, source: "external" as const })),
  ];
  for (const { note, source } of sources) {
    try {
      valid.push({ checkpoint: verifyCheckpoint(note, options.publicKey), source });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      problems.push({
        code: "checkpoint_invalid",
        message: `A checkpoint ${fromSource(source)} is not valid: ${reason}`,
      });
    }
  }

  const origin = options.expectedOrigin ?? valid[0]?.checkpoint.origin ?? null;
  const ours = valid.filter(({ checkpoint, source }) => {
    const sameLedger =
      checkpoint.origin === origin &&
      checkpoint.origin.endsWith(`/${encodeURIComponent(ledger.tenant_id)}`);
    if (!sameLedger) {
      problems.push({
        code: "checkpoint_wrong_ledger",
        message: `A checkpoint ${fromSource(source)} is for the ledger "${checkpoint.origin}", not for tenant "${ledger.tenant_id}"${origin === null ? "" : ` (${origin})`}`,
      });
    }
    return sameLedger;
  });

  // 2. The chain: every entry in its place and linked to the one before it.
  const wanted = new Set(ours.map(({ checkpoint }) => checkpoint.size));
  const roots = new Map<number, string>();
  const tree = new MerkleAccumulator();
  if (wanted.has(0)) roots.set(0, tree.root().toString("hex"));

  let previousHash: string | null = null;
  for (const [index, entry] of ledger.entries.entries()) {
    const position = index + 1;
    if (entry.seq !== position) {
      problems.push({
        code: "sequence_broken",
        seq: position,
        message: `Position ${String(position)} holds entry number ${String(entry.seq)}: an entry was removed, added or moved`,
      });
    }
    if (entry.tenant_id !== ledger.tenant_id) {
      problems.push({
        code: "tenant_mismatch",
        seq: position,
        message: `Entry ${String(position)} belongs to tenant "${entry.tenant_id}", not "${ledger.tenant_id}"`,
      });
    }
    if (entry.prev_hash !== previousHash) {
      problems.push({
        code: "chain_broken",
        seq: position,
        message:
          position === 1
            ? "Entry 1 claims to follow another entry: the start of the ledger was removed"
            : `Entry ${String(position)} does not link to entry ${String(position - 1)}: an entry was changed, removed or moved`,
      });
    }
    previousHash = hashEntry(entry);
    tree.add(Buffer.from(previousHash, "hex"));
    if (wanted.has(position)) roots.set(position, tree.root().toString("hex"));
  }

  // 3. Checkpoints: the signed state must match what the entries add up to.
  let coveredEntries = 0;
  let contradicted = false;
  for (const { checkpoint, source } of ours) {
    const root = roots.get(checkpoint.size);
    contradicted ||= root !== checkpoint.rootHash;
    if (root === undefined) {
      problems.push({
        code: "entries_missing",
        message: `A checkpoint ${fromSource(source)} covers ${countOf(checkpoint.size)}, but the export holds only ${String(ledger.entries.length)}: entries were removed from the end`,
      });
    } else if (root !== checkpoint.rootHash) {
      problems.push({
        code: "checkpoint_mismatch",
        message: `The first ${countOf(checkpoint.size)} do not match the checkpoint ${fromSource(source)} that was signed for them: the ledger was changed after signing`,
      });
    } else {
      coveredEntries = Math.max(coveredEntries, checkpoint.size);
    }
  }

  // 4. Records: each one present must be exactly what its entry committed to.
  const records = new Map<string, LedgerRecord>();
  for (const record of ledger.records) {
    if (records.has(record.record_id)) {
      problems.push({
        code: "record_unexpected",
        message: `Record ${record.record_id} appears more than once`,
      });
    }
    records.set(record.record_id, record);
  }
  let verified = 0;
  let erased = 0;
  const used = new Set<string>();
  for (const entry of ledger.entries) {
    const stored = records.get(entry.record_id);
    if (stored === undefined) {
      erased += 1;
      continue;
    }
    if (used.has(entry.record_id)) {
      problems.push({
        code: "record_unexpected",
        seq: entry.seq,
        message: `Entry ${String(entry.seq)} points to record ${entry.record_id}, which another entry already uses`,
      });
      continue;
    }
    used.add(entry.record_id);
    if (hashRecord(stored.record, stored.salt) !== entry.record_hash) {
      problems.push({
        code: "record_changed",
        seq: entry.seq,
        message: `Record ${entry.record_id} (entry ${String(entry.seq)}) is not the one the ledger recorded: it was changed`,
      });
      continue;
    }
    const mismatch = repeatedFieldMismatch(entry, stored.record);
    if (mismatch !== undefined) {
      problems.push({
        code: "record_mismatch",
        seq: entry.seq,
        message: `Entry ${String(entry.seq)} and its record disagree on "${mismatch}"`,
      });
      continue;
    }
    verified += 1;
  }
  for (const id of records.keys()) {
    if (!used.has(id)) {
      problems.push({
        code: "record_unexpected",
        message: `Record ${id} is not referred to by any ledger entry`,
      });
    }
  }

  // 5. What the check could not vouch for.
  if (ours.length === 0 && ledger.entries.length > 0) {
    problems.push({
      code: "not_signed",
      message:
        "The export holds no valid signed checkpoint for this ledger, so nothing proves its entries are the original ones",
    });
  } else if (coveredEntries < ledger.entries.length && !contradicted) {
    const first = coveredEntries + 1;
    warnings.push({
      code: "entries_not_covered",
      seq: first,
      message: `Entries ${String(first)} to ${String(ledger.entries.length)} are newer than the last signed checkpoint and are not yet protected by a signature`,
    });
  }
  if (external.length === 0) {
    warnings.push({
      code: "no_external_checkpoints",
      message:
        "No outside copy of the checkpoints was supplied, so this check cannot tell whether the newest entries were removed or whether someone holding the signing key rewrote the ledger",
    });
  }

  return {
    ok: problems.length === 0,
    tenantId: ledger.tenant_id,
    origin,
    entries: ledger.entries.length,
    coveredEntries,
    records: { verified, erased },
    checkpoints: {
      stored: ours.filter((item) => item.source === "stored").length,
      external: ours.filter((item) => item.source === "external").length,
    },
    problems,
    warnings,
  };
}

function fromSource(source: "stored" | "external"): string {
  return source === "stored" ? "in the export" : "from the outside copy";
}

function countOf(size: number): string {
  return size === 1 ? "1 entry" : `${String(size)} entries`;
}

/** Fields that an entry repeats from its record must say the same thing in both. */
function repeatedFieldMismatch(entry: LedgerEntry, record: JsonValue): string | undefined {
  if (record === null || typeof record !== "object" || Array.isArray(record)) return undefined;
  const fields = record as Readonly<Record<string, JsonValue>>;
  return (["record_id", "tenant_id", "type", "ts"] as const).find(
    (name) => Object.hasOwn(fields, name) && fields[name] !== entry[name],
  );
}

/** Describes what is wrong with the overall shape of an export, if anything. */
function shapeProblem(input: unknown): string | undefined {
  if (!isObject(input)) return "The export is not a JSON object";
  if (input["format"] !== "glejt-ledger-export") return "This is not a Glejt ledger export";
  if (input["schema_version"] !== 1) {
    return `Unsupported export version ${JSON.stringify(input["schema_version"])}; this tool reads version 1`;
  }
  if (!isNonEmptyString(input["tenant_id"])) return "The export does not name its tenant";

  const { entries, records, checkpoints } = input;
  if (!Array.isArray(entries) || !Array.isArray(records) || !Array.isArray(checkpoints)) {
    return "The export must contain the lists: entries, records and checkpoints";
  }
  const badEntry = entries.findIndex((entry) => !isEntry(entry));
  if (badEntry !== -1) return `Entry at position ${String(badEntry + 1)} is malformed`;
  const badRecord = records.findIndex((record) => !isRecord(record));
  if (badRecord !== -1) return `Record at position ${String(badRecord + 1)} is malformed`;
  if (!checkpoints.every((note) => typeof note === "string")) {
    return "Every checkpoint must be a piece of text";
  }
  return undefined;
}

const ENTRY_KEYS = [
  "prev_hash",
  "record_hash",
  "record_id",
  "schema_version",
  "seq",
  "tenant_id",
  "ts",
  "type",
];
const HASH = /^[0-9a-f]{64}$/;

function isEntry(value: unknown): value is LedgerEntry {
  if (!isObject(value)) return false;
  const prev = value["prev_hash"];
  return (
    Object.keys(value).sort().join() === ENTRY_KEYS.join() &&
    value["schema_version"] === 1 &&
    Number.isSafeInteger(value["seq"]) &&
    isNonEmptyString(value["tenant_id"]) &&
    isNonEmptyString(value["type"]) &&
    isNonEmptyString(value["ts"]) &&
    isNonEmptyString(value["record_id"]) &&
    typeof value["record_hash"] === "string" &&
    HASH.test(value["record_hash"]) &&
    (prev === null || (typeof prev === "string" && HASH.test(prev)))
  );
}

function isRecord(value: unknown): value is LedgerRecord {
  if (!isObject(value)) return false;
  if (!isNonEmptyString(value["record_id"]) || !isNonEmptyString(value["salt"])) return false;
  try {
    // A record that cannot be hashed cannot be checked either.
    hashRecord(value["record"] as JsonValue, value["salt"]);
    return true;
  } catch {
    return false;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
