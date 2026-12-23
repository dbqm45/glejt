import { createHash } from "node:crypto";

/**
 * Merkle tree hashing as defined by RFC 6962, section 2.1. Leaves and inner
 * nodes are hashed with different prefixes, so one can never pass for the other.
 */

/** Hash of a leaf: SHA-256(0x00 || data). */
export function leafHash(data: Uint8Array): Buffer {
  return createHash("sha256").update(LEAF_PREFIX).update(data).digest();
}

function nodeHash(left: Uint8Array, right: Uint8Array): Buffer {
  return createHash("sha256").update(NODE_PREFIX).update(left).update(right).digest();
}

const LEAF_PREFIX = Uint8Array.of(0x00);
const NODE_PREFIX = Uint8Array.of(0x01);

/**
 * Computes the root of a growing Merkle tree without keeping its leaves.
 * It holds one hash per complete subtree, which is at most log2(size) hashes.
 */
export class MerkleAccumulator {
  /** Roots of the complete subtrees, largest first. Sizes are distinct powers of two. */
  readonly #peaks: { hash: Uint8Array; height: number }[] = [];
  #size = 0;

  /** Number of leaves added so far. */
  get size(): number {
    return this.#size;
  }

  /** Appends a leaf, given its leaf hash. */
  add(hash: Uint8Array): void {
    let peak = { hash, height: 0 };
    for (;;) {
      const last = this.#peaks.at(-1);
      if (last?.height !== peak.height) break;
      this.#peaks.pop();
      peak = { hash: nodeHash(last.hash, peak.hash), height: peak.height + 1 };
    }
    this.#peaks.push(peak);
    this.#size += 1;
  }

  /** Root hash of the tree over all leaves added so far. */
  root(): Buffer {
    let root: Uint8Array | undefined;
    for (const peak of this.#peaks.toReversed()) {
      root = root === undefined ? peak.hash : nodeHash(peak.hash, root);
    }
    return root === undefined ? createHash("sha256").digest() : Buffer.from(root);
  }
}

/** Root hash of the Merkle tree over the given leaf hashes. */
export function merkleRoot(leafHashes: Iterable<Uint8Array>): Buffer {
  const accumulator = new MerkleAccumulator();
  for (const hash of leafHashes) accumulator.add(hash);
  return accumulator.root();
}
