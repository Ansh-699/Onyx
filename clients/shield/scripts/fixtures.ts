// Writes programs/shield/tests/fixtures/proofs.json: one real bet proof, one
// real withdraw (spend) proof and one extData sample, in the bytes the shield
// program reads. Proofs are randomized, so rerunning changes the file.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { ACTION, USDC, blinding, extDataBytes, extDataHash, keysFromSk, noteCommitment, type Note } from "../src/note.ts";
import { MerkleTree } from "../src/tree.ts";
import { proofBytes, proveBet, proveWithdraw, type Proved } from "../src/prove.ts";

const root = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const art = (c: string) => ({ wasm: root(`app/public/zk/${c}.wasm`), zkey: root(`app/public/zk/${c}.zkey`) });
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const out = (p: Proved) => ({ proof: hex(proofBytes(p.proof)), publicInputs: p.publicInputs.map(hex) });

const keys = keysFromSk(42n);
const pool = new Uint8Array(32).fill(1);
const relayer = new Uint8Array(32).fill(2);
const tree = new MerkleTree([5n, 6n]);
const note: Note = { amount: 2_000_000n, asset: USDC, blinding: blinding(keys, 0) };
note.index = tree.insert(noteCommitment(keys, note));

const bet = await proveBet({ tree, inputs: [{ keys, note }], keys, market: 3n, side: 1, stake: 1_000_000n, fee: 1_000n, betBlinding: blinding(keys, 1), changeBlinding: blinding(keys, 2), pool, relayer, artifacts: art("bet") });
const spend = await proveWithdraw({ tree, inputs: [{ keys, note }], keys, exitAmount: 500_000n, changeBlinding: blinding(keys, 3), pool, relayer, recipient: new Uint8Array(32).fill(3), fee: 1_000n, artifacts: art("spend") });
const ext = { action: ACTION.redeem, pool, market: 3n, recipient: new Uint8Array(32), relayer, fee: 7n, mintInner: 123456789n };

writeFileSync(
  root("programs/shield/tests/fixtures/proofs.json"),
  JSON.stringify({ bet: out(bet), spend: out(spend), extData: { bytes: hex(extDataBytes(ext)), hash: (await extDataHash(ext)).toString(16).padStart(64, "0") } }, null, 2) + "\n",
);
await (globalThis as { curve_bn128?: { terminate(): Promise<void> } }).curve_bn128?.terminate();
