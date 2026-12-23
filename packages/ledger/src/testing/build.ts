import { ledgerOrigin, signCheckpoint } from "../checkpoint.js";
import { hashEntry, hashRecord, nextEntry, type LedgerEntry, type LedgerRecord } from "../entry.js";
import { merkleRoot } from "../merkle.js";
import { createEd25519Signer, generateEd25519KeyPair, type NoteSigner } from "../signed-note.js";
import type { LedgerExport } from "../verify.js";

export const BASE_ORIGIN = "ledger.example.com/glejt";

export function newKey(): { signer: NoteSigner; publicKey: Uint8Array } {
  const signer = createEd25519Signer(generateEd25519KeyPair().privateKeyPem);
  return { signer, publicKey: signer.publicKey };
}

/** Root over the first `size` entries, as checkpoints state it. */
export function rootOf(entries: readonly LedgerEntry[], size = entries.length): string {
  return merkleRoot(entries.slice(0, size).map((e) => Buffer.from(hashEntry(e), "hex"))).toString(
    "hex",
  );
}

export function checkpointFor(
  entries: readonly LedgerEntry[],
  size: number,
  signer: NoteSigner,
  tenantId = "shop_1",
): Promise<string> {
  return signCheckpoint(
    { origin: ledgerOrigin(BASE_ORIGIN, tenantId), size, rootHash: rootOf(entries, size) },
    signer,
  );
}

/** Builds entries and records the way a store does, with fixed salts so tests are repeatable. */
export function buildEntries(
  count: number,
  tenantId = "shop_1",
): { entries: LedgerEntry[]; records: LedgerRecord[] } {
  const entries: LedgerEntry[] = [];
  const records: LedgerRecord[] = [];
  for (let index = 1; index <= count; index += 1) {
    const record = {
      record_id: `rec_${String(index)}`,
      tenant_id: tenantId,
      type: index % 2 === 0 ? "authorized" : "proposed",
      ts: new Date(Date.UTC(2026, 11, 23, 10, 0, index)).toISOString(),
      detail: { amount: index * 10 },
    };
    const salt = Buffer.alloc(32, index).toString("base64");
    records.push({ record_id: record.record_id, salt, record });
    entries.push(
      nextEntry(entries.at(-1), {
        tenant_id: tenantId,
        type: record.type,
        ts: record.ts,
        record_id: record.record_id,
        record_hash: hashRecord(record, salt),
      }),
    );
  }
  return { entries, records };
}

/** A ledger export of `count` entries with a signed checkpoint at each of the given sizes. */
export async function buildExport(
  count: number,
  options: { checkpointsAt?: readonly number[]; signer: NoteSigner; tenantId?: string },
): Promise<LedgerExport> {
  const tenantId = options.tenantId ?? "shop_1";
  const { entries, records } = buildEntries(count, tenantId);
  const checkpoints = await Promise.all(
    (options.checkpointsAt ?? [count]).map((size) =>
      checkpointFor(entries, size, options.signer, tenantId),
    ),
  );
  return {
    schema_version: 1,
    format: "glejt-ledger-export",
    tenant_id: tenantId,
    entries,
    records,
    checkpoints,
  };
}

/**
 * What a careful forger does: after changing entries, recompute every link
 * so the chain is consistent again.
 */
export function relink(entries: readonly LedgerEntry[]): LedgerEntry[] {
  const result: LedgerEntry[] = [];
  for (const [index, entry] of entries.entries()) {
    const previous = result.at(-1);
    result.push({
      ...entry,
      seq: index + 1,
      prev_hash: previous === undefined ? null : hashEntry(previous),
    });
  }
  return result;
}
