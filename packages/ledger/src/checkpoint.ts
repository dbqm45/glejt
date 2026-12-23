import { decodeBase64, NoteError, signNote, verifyNote, type NoteSigner } from "./signed-note.js";

/**
 * Ledger checkpoints in the C2SP transparency-log format
 * (c2sp.org/tlog-checkpoint): a signed note whose text is
 *
 *     <origin>
 *     <number of entries>
 *     <base64 Merkle root>
 *
 * A checkpoint says: "at this size, the ledger had exactly this content".
 */
export interface Checkpoint {
  /** Unique name of the ledger this checkpoint belongs to. */
  readonly origin: string;
  /** Number of entries the checkpoint covers. */
  readonly size: number;
  /** Merkle root over those entries, as lowercase hex. */
  readonly rootHash: string;
}

const ROOT_LENGTH = 32;

/**
 * The origin of one tenant's ledger. Each tenant has its own ledger, so its
 * checkpoints can never be passed off as another tenant's.
 */
export function ledgerOrigin(base: string, tenantId: string): string {
  if (base.length === 0 || /[\s+]/u.test(base) || base.endsWith("/")) {
    throw new TypeError(
      "The origin must be non-empty, without spaces, plus signs or a final slash",
    );
  }
  if (tenantId.length === 0) throw new TypeError("The tenant id must not be empty");
  return `${base}/${encodeURIComponent(tenantId)}`;
}

/** Signs a checkpoint. The key signs under the ledger's origin, as the format recommends. */
export function signCheckpoint(checkpoint: Checkpoint, signer: NoteSigner): Promise<string> {
  const { origin, size, rootHash } = checkpoint;
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new TypeError("The checkpoint size must be a non-negative integer");
  }
  if (!/^[0-9a-f]{64}$/.test(rootHash)) {
    throw new TypeError("The checkpoint root hash must be 64 lowercase hex characters");
  }
  const root = Buffer.from(rootHash, "hex").toString("base64");
  return signNote(`${origin}\n${String(size)}\n${root}\n`, origin, signer);
}

/**
 * Checks a checkpoint's signature against the given public key and returns
 * its content. Throws `NoteError` if the checkpoint is malformed or not
 * validly signed by that key.
 */
export function verifyCheckpoint(note: string, publicKey: Uint8Array): Checkpoint {
  const origin = note.slice(0, Math.max(0, note.indexOf("\n")));
  if (origin.length === 0) throw new NoteError("A checkpoint must start with its origin");

  const { text } = verifyNote(note, { keyName: origin, publicKey });
  const lines = text.slice(0, -1).split("\n");
  const [, size, root] = lines;
  if (lines.length !== 3 || size === undefined || root === undefined) {
    throw new NoteError("A checkpoint must have exactly three lines: origin, size and root hash");
  }
  if (!/^(0|[1-9][0-9]*)$/.test(size) || !Number.isSafeInteger(Number(size))) {
    throw new NoteError("The checkpoint size is not a valid number");
  }
  const rootBytes = decodeBase64(root);
  if (rootBytes.length !== ROOT_LENGTH) {
    throw new NoteError("The checkpoint root hash must be 32 bytes");
  }
  return { origin, size: Number(size), rootHash: rootBytes.toString("hex") };
}
