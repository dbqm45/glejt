import { createHash } from "node:crypto";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { leafHash, MerkleAccumulator, merkleRoot } from "./merkle.js";

// Test vectors used by Certificate Transparency implementations of RFC 6962.
const LEAVES = [
  "",
  "00",
  "10",
  "2021",
  "3031",
  "40414243",
  "5051525354555657",
  "606162636465666768696a6b6c6d6e6f",
];
const ROOTS = [
  "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
  "fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125",
  "aeb6bcfe274b70a14fb067a5e5578264db0fa9b51af5e0ba159158f329e06e77",
  "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
  "4e3bbb1f7b478dcfe71fb631631519a3bca12c9aefca1612bfce4c13a86264d4",
  "76e67dadbcdf1e10e1b74ddc608abd2f98dfb16fbce75277b5232a127f2087ef",
  "ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c",
  "5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328",
];

/** The definition from RFC 6962, section 2.1, written as plainly as possible. */
function referenceRoot(hashes: Uint8Array[]): Buffer {
  if (hashes.length === 0) return createHash("sha256").digest();
  const [only] = hashes;
  if (hashes.length === 1 && only !== undefined) return Buffer.from(only);
  let split = 1;
  while (split * 2 < hashes.length) split *= 2;
  return createHash("sha256")
    .update(Uint8Array.of(1))
    .update(referenceRoot(hashes.slice(0, split)))
    .update(referenceRoot(hashes.slice(split)))
    .digest();
}

describe("Merkle tree (RFC 6962)", () => {
  it("hashes the empty tree to SHA-256 of nothing", () => {
    expect(merkleRoot([]).toString("hex")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  it("matches the published test vectors at every size", () => {
    const hashes = LEAVES.map((leaf) => leafHash(Buffer.from(leaf, "hex")));

    const roots = ROOTS.map((_, index) => merkleRoot(hashes.slice(0, index + 1)).toString("hex"));

    expect(roots).toEqual(ROOTS);
  });

  it("gives the same root while growing as when computed in one go", () => {
    const hashes = LEAVES.map((leaf) => leafHash(Buffer.from(leaf, "hex")));
    const tree = new MerkleAccumulator();

    for (const [index, hash] of hashes.entries()) {
      tree.add(hash);
      expect(tree.size).toBe(index + 1);
      expect(tree.root().toString("hex")).toBe(ROOTS[index]);
    }
  });

  it("agrees with the definition for any number of leaves", async () => {
    await fc.assert(
      fc.property(fc.array(fc.uint8Array({ maxLength: 8 }), { maxLength: 70 }), (leaves) => {
        const hashes = leaves.map((leaf) => leafHash(leaf));
        expect(merkleRoot(hashes)).toEqual(referenceRoot(hashes));
      }),
    );
  });

  it("changes the root when any leaf changes or two leaves swap places", async () => {
    await fc.assert(
      fc.property(
        fc.uniqueArray(fc.uint8Array({ minLength: 1, maxLength: 8 }), {
          minLength: 2,
          maxLength: 40,
          selector: (leaf) => Buffer.from(leaf).toString("hex"),
        }),
        fc.nat(),
        fc.nat(),
        (leaves, a, b) => {
          const hashes = leaves.map((leaf) => leafHash(leaf));
          const first = a % hashes.length;
          const second = (first + 1 + (b % (hashes.length - 1))) % hashes.length;
          const swapped = hashes.with(first, hashes[second] ?? Buffer.alloc(0));
          swapped[second] = hashes[first] ?? Buffer.alloc(0);

          expect(merkleRoot(swapped)).not.toEqual(merkleRoot(hashes));
          expect(merkleRoot(hashes.toSpliced(first, 1))).not.toEqual(merkleRoot(hashes));
        },
      ),
    );
  });

  it("carries on from a saved state exactly as if it had never stopped", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.uint8Array({ maxLength: 8 }), { maxLength: 40 }),
        fc.array(fc.uint8Array({ maxLength: 8 }), { maxLength: 40 }),
        (before, after) => {
          const whole = new MerkleAccumulator();
          for (const leaf of before) whole.add(leafHash(leaf));

          const resumed = MerkleAccumulator.restore(whole.size, whole.peaks());
          expect(resumed.root()).toEqual(whole.root());
          for (const leaf of after) {
            whole.add(leafHash(leaf));
            resumed.add(leafHash(leaf));
          }

          expect(resumed.size).toBe(before.length + after.length);
          expect(resumed.root()).toEqual(whole.root());
          expect(resumed.peaks()).toEqual(whole.peaks());
        },
      ),
    );
  });

  it("refuses a saved state that cannot be a tree of that size", () => {
    const tree = new MerkleAccumulator();
    for (const leaf of ["a", "b", "c"]) tree.add(leafHash(Buffer.from(leaf)));

    expect(() => MerkleAccumulator.restore(3, tree.peaks().slice(1))).toThrow(/2 peaks, not 1/);
    expect(() => MerkleAccumulator.restore(4, tree.peaks())).toThrow(/1 peaks, not 2/);
    expect(() => MerkleAccumulator.restore(-1, [])).toThrow(RangeError);
    expect(() => MerkleAccumulator.restore(1, ["zz"])).toThrow(/SHA-256/);
    expect(MerkleAccumulator.restore(0, []).root()).toEqual(new MerkleAccumulator().root());
  });

  it("tells a leaf from an inner node with the same bytes", () => {
    const left = leafHash(Buffer.from("a"));
    const right = leafHash(Buffer.from("b"));
    const inner = Buffer.concat([left, right]);

    expect(leafHash(inner)).not.toEqual(merkleRoot([left, right]));
  });
});
