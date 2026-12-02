// Depth-20 Poseidon(2) Merkle tree rebuilt from the pool's full leaf list.
// Empty leaves are 0; an empty subtree of height i hashes to ZEROS[i].
import { poseidon2 } from "poseidon-lite";

export const DEPTH = 20;

export const ZEROS: bigint[] = [0n];
for (let i = 0; i < DEPTH; i++) ZEROS.push(poseidon2([ZEROS[i], ZEROS[i]]));

export class MerkleTree {
  /** layers[0] = leaves, layers[DEPTH] = [root]. Missing nodes are ZEROS[level]. */
  private layers: bigint[][];

  constructor(leaves: bigint[] = []) {
    if (leaves.length > 2 ** DEPTH) throw new Error("tree is full");
    this.layers = [leaves.slice()];
    for (let level = 0; level < DEPTH; level++) {
      const below = this.layers[level];
      const up: bigint[] = [];
      for (let i = 0; i < below.length; i += 2) up.push(poseidon2([below[i], below[i + 1] ?? ZEROS[level]]));
      this.layers.push(up);
    }
  }

  get leaves(): bigint[] {
    return this.layers[0];
  }

  root(): bigint {
    return this.layers[DEPTH][0] ?? ZEROS[DEPTH];
  }

  /** Append a leaf and update its path. Returns the new leaf's index. */
  insert(leaf: bigint): number {
    const index = this.layers[0].length;
    if (index >= 2 ** DEPTH) throw new Error("tree is full");
    this.layers[0].push(leaf);
    let i = index;
    for (let level = 0; level < DEPTH; level++, i >>= 1) {
      const left = this.layers[level][i & ~1];
      const right = this.layers[level][i | 1] ?? ZEROS[level];
      this.layers[level + 1][i >> 1] = poseidon2([left, right]);
    }
    return index;
  }

  /** Sibling hashes from the leaf up; bit i of `index` says whether the node at level i is a right child. */
  path(index: number): bigint[] {
    if (index >= this.layers[0].length) throw new Error(`no leaf at ${index}`);
    const out: bigint[] = [];
    for (let level = 0; level < DEPTH; level++, index >>= 1) out.push(this.layers[level][index ^ 1] ?? ZEROS[level]);
    return out;
  }
}
