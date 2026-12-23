import { randomBytes } from "node:crypto";
import { canonicalize, hashCanonical, type JsonValue } from "./canonical.js";
import { leafHash } from "./merkle.js";

/**
 * One line of a tenant's ledger. It holds no business data, only a hash of
 * the record it stands for and a link to the entry before it.
 */
export type LedgerEntry = {
  readonly schema_version: 1;
  readonly tenant_id: string;
  /** Position in the tenant's ledger, starting at 1 with no gaps. */
  readonly seq: number;
  /** Kind of record, e.g. `authorized`. */
  readonly type: string;
  /** ISO 8601 timestamp in UTC. */
  readonly ts: string;
  readonly record_id: string;
  /** Salted hash of the record. See `hashRecord`. */
  readonly record_hash: string;
  /** Hash of the previous entry, or null for the first one. */
  readonly prev_hash: string | null;
};

/** A record as kept next to the ledger: the data plus the salt its hash was made with. */
export type LedgerRecord = {
  readonly record_id: string;
  readonly salt: string;
  readonly record: JsonValue;
};

/**
 * Hash of an entry, as lowercase hex. It serves two purposes at once: the
 * next entry stores it as `prev_hash`, and it is the entry's leaf in the
 * Merkle tree that checkpoints sign (RFC 6962 leaf hash of the canonical JSON).
 */
export function hashEntry(entry: LedgerEntry): string {
  return leafHash(Buffer.from(canonicalize(entry), "utf8")).toString("hex");
}

/**
 * Hash of a record together with its salt.
 *
 * The salt is random and stored with the record. Deleting both leaves a hash
 * that cannot be linked back to the data, even by someone who can guess what
 * the record said, while the ledger itself stays verifiable.
 */
export function hashRecord(record: JsonValue, salt: string): string {
  return hashCanonical({ record, salt });
}

/** A fresh random salt for `hashRecord`. */
export function newSalt(): string {
  return randomBytes(32).toString("base64");
}

/** Builds the entry that follows `previous` in a tenant's ledger. */
export function nextEntry(
  previous: LedgerEntry | undefined,
  fields: Pick<LedgerEntry, "tenant_id" | "type" | "ts" | "record_id" | "record_hash">,
): LedgerEntry {
  if (previous !== undefined && previous.tenant_id !== fields.tenant_id) {
    throw new Error("A ledger holds entries of one tenant only");
  }
  return {
    schema_version: 1,
    tenant_id: fields.tenant_id,
    seq: (previous?.seq ?? 0) + 1,
    type: fields.type,
    ts: fields.ts,
    record_id: fields.record_id,
    record_hash: fields.record_hash,
    prev_hash: previous === undefined ? null : hashEntry(previous),
  };
}
