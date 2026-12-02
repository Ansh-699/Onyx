import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { poseidon1, poseidon2, poseidon3 } from "poseidon-lite";
import * as snarkjs from "snarkjs";

import {
  ACTION,
  P,
  USDC,
  betAsset,
  blinding,
  commitment,
  decodeNote,
  encodeNote,
  extDataBytes,
  extDataHash,
  inner,
  keysFromSignature,
  keysFromSk,
  noteCommitment,
  noteNullifier,
  scan,
  winAsset,
  type Note,
} from "../src/note.ts";
import { MerkleTree, ZEROS } from "../src/tree.ts";
import {
  betWitness,
  proveBet,
  proveRedeem,
  proveRefund,
  proveRegister,
  proveWithdraw,
  spendWitness,
  type Proved,
} from "../src/prove.ts";

const root = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const zk = (f: string) => root(`app/public/zk/${f}`);
const BET = { wasm: zk("bet.wasm"), zkey: zk("bet.zkey") };
const SPEND = { wasm: zk("spend.wasm"), zkey: zk("spend.zkey") };
const vkey = (c: string) => JSON.parse(readFileSync(zk(`${c}_vkey.json`), "utf8"));
const BET_VK = vkey("bet");
const SPEND_VK = vkey("spend");

const keys = keysFromSk(0x1234567890abcdefn);
const POOL = new Uint8Array(32).fill(7);
const RELAYER = new Uint8Array(32).fill(9);
const RECIPIENT = new Uint8Array(32).fill(4);
const MARKET = 42n;
const times: Record<string, number> = {};

// snarkjs keeps its curve worker threads alive; stop them so node exits.
after(() => (globalThis as { curve_bn128?: { terminate(): Promise<void> } }).curve_bn128?.terminate());

async function timed<T>(name: string, f: () => Promise<T>): Promise<T> {
  const t = performance.now();
  const out = await f();
  times[name] = Math.round(performance.now() - t);
  return out;
}

async function verified(p: Proved, vk: unknown) {
  assert.equal(await snarkjs.groth16.verify(vk, p.raw.publicSignals, p.raw.proof), true);
}

/** Deposits two USDC notes behind some other users' leaves. */
function pool() {
  const tree = new MerkleTree([11n, 22n, 33n]);
  const a: Note = { amount: 5_000_000n, asset: USDC, blinding: blinding(keys, 0) };
  const b: Note = { amount: 3_000_000n, asset: USDC, blinding: blinding(keys, 1) };
  a.index = tree.insert(noteCommitment(keys, a));
  b.index = tree.insert(noteCommitment(keys, b));
  return { tree, a, b };
}

test("poseidon matches circomlib and the shared Rust vectors", () => {
  // circomlib's published Poseidon([1, 2]).
  assert.equal(poseidon2([1n, 2n]), 0x115cc0f5e7d690413df64c6b9662e9cf2a3617f2743245519e19607a4417189an);
  const vectors = JSON.parse(readFileSync(root("clients/shield/test/fixtures/poseidon.json"), "utf8"));
  const fns = [undefined, poseidon1, poseidon2, poseidon3];
  for (const v of vectors) assert.equal(fns[v.inputs.length]!(v.inputs.map(BigInt)), BigInt(v.output), v.name);
  assert.equal(vectors.length, 10);
});

test("keys come from a signature, notes round-trip, the tree matches a rebuild", async () => {
  const sig = new Uint8Array(64).fill(3);
  const k1 = await keysFromSignature(sig);
  assert.deepEqual(k1, await keysFromSignature(sig));
  assert.ok(k1.sk < P);
  assert.equal(k1.pk, poseidon1([k1.sk]));

  const n: Note = { amount: 123n, asset: betAsset(MARKET, 1n), blinding: blinding(keys, 9), index: 77 };
  assert.deepEqual(decodeNote(encodeNote(n)), n);
  assert.deepEqual(decodeNote(encodeNote({ ...n, index: undefined })), { ...n, index: undefined });

  const t = new MerkleTree();
  assert.equal(t.root(), ZEROS[20]);
  for (const leaf of [5n, 6n, 7n]) t.insert(leaf);
  assert.equal(t.root(), new MerkleTree([5n, 6n, 7n]).root());
  // Depth-2 check by hand: ((5,6),(7,0)) then 18 empty levels above.
  let h = poseidon2([poseidon2([5n, 6n]), poseidon2([7n, 0n])]);
  for (let i = 2; i < 20; i++) h = poseidon2([h, ZEROS[i]]);
  assert.equal(t.root(), h);
});

test("extDataHash: fixed layout, top three bits cleared", async () => {
  const e = { action: ACTION.withdraw, pool: POOL, market: 0n, recipient: RECIPIENT, relayer: RELAYER, fee: 5n, mintInner: 0n };
  const b = extDataBytes(e);
  assert.equal(b.length, 145);
  assert.equal(b[0], 1);
  assert.equal(b[112], 5);
  const h = await extDataHash(e);
  assert.ok(h < 1n << 253n);
  assert.notEqual(h, await extDataHash({ ...e, action: ACTION.refund }));
  assert.notEqual(h, await extDataHash({ ...e, relayer: RECIPIENT }));
});

test("bet, withdraw, register, redeem and refund prove and verify", async () => {
  const { tree, a, b } = pool();
  const stake = 4_000_000n;
  const fee = 10_000n;
  const bet = await timed("bet", () =>
    proveBet({ tree, inputs: [{ keys, note: a }, { keys, note: b }], keys, market: MARKET, side: 1, stake, fee, betBlinding: blinding(keys, 2), changeBlinding: blinding(keys, 3), pool: POOL, relayer: RELAYER, artifacts: BET }),
  );
  await verified(bet, BET_VK);
  assert.deepEqual(bet.publicSignals, [
    tree.root(),
    noteNullifier(keys, a),
    noteNullifier(keys, b),
    noteCommitment(keys, bet.bet),
    noteCommitment(keys, bet.change),
    MARKET,
    stake,
    fee,
    await extDataHash(bet.extData),
  ]);
  assert.equal(bet.change.amount, 8_000_000n - stake - fee);
  // Neither the side nor the bet asset is public.
  for (const hidden of [1n, betAsset(MARKET, 0n), betAsset(MARKET, 1n)]) assert.ok(!bet.publicSignals.includes(hidden));
  assert.equal(bet.proof.a.length + bet.proof.b.length + bet.proof.c.length, 256);
  assert.ok(bet.publicInputs.every((x) => x.length === 32));

  bet.bet.index = tree.insert(noteCommitment(keys, bet.bet));
  bet.change.index = tree.insert(noteCommitment(keys, bet.change));

  const withdraw = await timed("withdraw", () =>
    proveWithdraw({ tree, inputs: [{ keys, note: bet.change }], keys, exitAmount: 2_000_000n, changeBlinding: blinding(keys, 4), pool: POOL, relayer: RELAYER, recipient: RECIPIENT, fee, artifacts: SPEND }),
  );
  await verified(withdraw, SPEND_VK);
  assert.deepEqual(withdraw.publicSignals.slice(4, 7), [0n, USDC, 2_000_000n]);

  const register = await timed("register", () =>
    proveRegister({ tree, inputs: [{ keys, note: bet.bet }], keys, market: MARKET, outcome: 1, exitAmount: stake, changeBlinding: blinding(keys, 5), mintBlinding: blinding(keys, 6), pool: POOL, relayer: RELAYER, fee: 0n, artifacts: SPEND }),
  );
  await verified(register, SPEND_VK);
  assert.deepEqual(register.publicSignals.slice(4, 7), [0n, betAsset(MARKET, 1n), stake]);

  // The program mints WIN(market) for `stake` to the inner bound in extData.
  const win: Note = { amount: stake, asset: winAsset(MARKET), blinding: blinding(keys, 6) };
  assert.equal(register.extData.mintInner, inner(keys.pk, win.blinding));
  win.index = tree.insert(commitment(stake, winAsset(MARKET), register.extData.mintInner));

  const redeem = await timed("redeem", () =>
    proveRedeem({ tree, inputs: [{ keys, note: win }], keys, market: MARKET, exitAmount: stake, changeBlinding: blinding(keys, 7), mintBlinding: blinding(keys, 8), pool: POOL, relayer: RELAYER, fee, artifacts: SPEND }),
  );
  await verified(redeem, SPEND_VK);

  const refund = await timed("refund", () =>
    proveRefund({ tree, inputs: [{ keys, note: bet.bet }], keys, market: MARKET, side: 1, exitAmount: stake, changeBlinding: blinding(keys, 9), mintBlinding: blinding(keys, 10), pool: POOL, relayer: RELAYER, fee, artifacts: SPEND }),
  );
  await verified(refund, SPEND_VK);
  // Refund shows the market, never the side.
  assert.deepEqual(refund.publicSignals.slice(4, 6), [1n, MARKET]);
  assert.ok(!refund.publicSignals.includes(betAsset(MARKET, 1n)));

  console.log("node proof times (ms, fullProve incl. witness):", JSON.stringify(times));
});

test("the owner recovers a bet by scanning; a stranger cannot find its side", async () => {
  const { tree, a } = pool();
  const w = await betWitness({ tree, inputs: [{ keys, note: a }], keys, market: MARKET, side: 0, stake: 1_000_000n, fee: 0n, betBlinding: blinding(keys, 2), changeBlinding: blinding(keys, 3), pool: POOL, relayer: RELAYER });
  const leaves = [...tree.leaves, ...(w.input.outCommitment as bigint[])];
  // The public bet data: market and stake. Both sides are guessed.
  const guesses = [0n, 1n].map((side) => ({ amount: 1_000_000n, asset: betAsset(MARKET, side) }));
  const mine = scan(keys, leaves, guesses, 20);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].asset, betAsset(MARKET, 0n));
  assert.equal(scan(keysFromSk(999n), leaves, guesses, 1000).length, 0);
});

/** No witness exists for `input`: the circuit itself rejects it, before any proving. */
async function rejects(input: Record<string, unknown>, wasm = SPEND.wasm) {
  await assert.rejects(snarkjs.wtns.calculate(input, wasm, { type: "mem" }), /Assert Failed|Error in template/);
}

const spendArgs = (tree: MerkleTree, notes: Note[], exitAmount: bigint, assetParam = USDC) => ({
  tree,
  inputs: notes.map((note) => ({ keys, note })),
  keys,
  assetMode: 0 as const,
  assetParam,
  exitAmount,
  changeBlinding: blinding(keys, 50),
  extData: { action: ACTION.withdraw, pool: POOL, market: 0n, recipient: RECIPIENT, relayer: RELAYER, fee: 0n, mintInner: 0n },
});

/** Insert a note with an arbitrary (attacker-chosen) amount or asset. */
function crafted(tree: MerkleTree, amount: bigint, asset = USDC): Note {
  const n: Note = { amount, asset, blinding: BigInt(tree.leaves.length) + 1000n };
  n.index = tree.insert(noteCommitment(keys, n));
  return n;
}

const MAX = (1n << 64n) - 1n;

test("the circuits reject a wrong root, a double spend and a bad nullifier", async () => {
  const { tree, a, b } = pool();
  const ok = (await spendWitness(spendArgs(tree, [a], 1n))).input;
  await snarkjs.wtns.calculate(ok, SPEND.wasm, { type: "mem" });

  // A note that is not at the index it claims, and a root the note is not in.
  await rejects((await spendWitness(spendArgs(tree, [{ ...a, index: 0 }], 1n))).input);
  await rejects({ ...ok, root: new MerkleTree([1n]).root() });
  // The same note twice in one proof.
  await rejects((await spendWitness(spendArgs(tree, [a, a], 1n))).input);
  // Across proofs the nullifier is deterministic, so the program's nullifier account stops a second spend.
  assert.equal((await spendWitness(spendArgs(tree, [a], 1n))).nullifiers[0], (await spendWitness(spendArgs(tree, [a, b], 2n))).nullifiers[0]);
  // A public nullifier that is not the note's.
  await rejects({ ...ok, nullifier: [(ok.nullifier as bigint[])[0] + 1n, (ok.nullifier as bigint[])[1]] });
});

test("the circuits keep value: sums and 64-bit ranges", async () => {
  const { tree, a } = pool();
  const w = await spendWitness(spendArgs(tree, [a], 1n));
  const outInner = w.input.outInner as bigint;
  const out = (amount: bigint) => ({ outAmount: amount, outCommitment: commitment(amount, USDC, outInner) });

  // Exit one more than the inputs hold.
  await rejects({ ...w.input, exitAmount: a.amount + 1n, ...out(0n) });
  // The same, with the change wrapped around the field to balance the sum.
  await rejects({ ...w.input, exitAmount: a.amount + 1n, ...out(P - 1n) });
  // Change that does not match the public output commitment, or keeps a different asset.
  await rejects({ ...w.input, outCommitment: commitment(a.amount - 1n, USDC, outInner + 1n) });
  await rejects({ ...w.input, outCommitment: commitment(a.amount - 1n, winAsset(MARKET), outInner) });
  // An input note of 2^64.
  await rejects((await spendWitness(spendArgs(tree, [crafted(tree, 1n << 64n)], 1n))).input);
  // An exit of 2^64, balanced by two max-size inputs.
  const big = await spendWitness(spendArgs(tree, [crafted(tree, MAX), crafted(tree, 1n)], 0n));
  await rejects({ ...big.input, exitAmount: 1n << 64n, ...out(0n) });

  // Bet: stake + change + fee must equal the inputs, the outputs must be the public commitments, the fee is 64-bit.
  const bw = await betWitness({ tree, inputs: [{ keys, note: crafted(tree, MAX) }, { keys, note: crafted(tree, 1n) }], keys, market: MARKET, side: 0, stake: 1n, fee: 0n, betBlinding: 1n, changeBlinding: 2n, pool: POOL, relayer: RELAYER });
  await snarkjs.wtns.calculate(bw.input, BET.wasm, { type: "mem" });
  const [betCm] = bw.input.outCommitment as bigint[];
  const change = (amount: bigint) => ({ changeAmount: amount, outCommitment: [betCm, commitment(amount, USDC, bw.input.changeInner as bigint)] });
  await rejects({ ...bw.input, ...change((bw.input.changeAmount as bigint) - 1n) }, BET.wasm);
  await rejects({ ...bw.input, outCommitment: [betCm + 1n, (bw.input.outCommitment as bigint[])[1]] }, BET.wasm);
  await rejects({ ...bw.input, outCommitment: [betCm, commitment(bw.input.changeAmount as bigint, USDC, 5n)] }, BET.wasm);
  // A bet funded by a non-USDC note.
  const win = crafted(tree, 10n, winAsset(MARKET));
  const viaWin = await betWitness({ tree, inputs: [{ keys, note: { ...win, asset: USDC } }], keys, market: MARKET, side: 0, stake: 10n, fee: 0n, betBlinding: 1n, changeBlinding: 2n, pool: POOL, relayer: RELAYER });
  await rejects(viaWin.input, BET.wasm);
  // fee = 2^64 takes the whole 2^64 of inputs: stake 0, change 0.
  const zeroBet = commitment(0n, betAsset(MARKET, 0n), bw.input.betInner as bigint);
  await rejects({ ...bw.input, fee: 1n << 64n, stake: 0n, changeAmount: 0n, outCommitment: [zeroBet, commitment(0n, USDC, bw.input.changeInner as bigint)] }, BET.wasm);
});

test("the circuits reject attempts to fake or leak the side", async () => {
  const { tree, a } = pool();
  const bw = await betWitness({ tree, inputs: [{ keys, note: a }], keys, market: MARKET, side: 1, stake: 1_000_000n, fee: 0n, betBlinding: blinding(keys, 2), changeBlinding: blinding(keys, 3), pool: POOL, relayer: RELAYER });
  // A side that is neither 0 nor 1 (the output commitment recomputed for it).
  const side2 = poseidon3([2n, MARKET, 2n]);
  await rejects({ ...bw.input, side: 2, outCommitment: [commitment(1_000_000n, side2, bw.input.betInner as bigint), (bw.input.outCommitment as bigint[])[1]] }, BET.wasm);

  const betNote: Note = { ...bw.bet, index: tree.insert(noteCommitment(keys, bw.bet)) };
  const refundArgs = {
    ...spendArgs(tree, [betNote], 1_000_000n, MARKET),
    assetMode: 1 as const,
    s: 1 as const,
    extData: { action: ACTION.refund, pool: POOL, market: MARKET, recipient: RECIPIENT, relayer: RELAYER, fee: 0n, mintInner: 0n },
  };
  const rw = await spendWitness(refundArgs);
  await snarkjs.wtns.calculate(rw.input, SPEND.wasm, { type: "mem" });
  // Claim the other side for a side-1 note, or register it as a side-0 winner.
  await rejects({ ...rw.input, s: 0 });
  await rejects({ ...rw.input, assetMode: 0, assetParam: betAsset(MARKET, 0n) });
  // A non-binary mode, even against a note crafted to match the asset it would give.
  const mode2Asset = (2n * betAsset(MARKET, 1n) - MARKET + P) % P;
  const m2 = await spendWitness({ ...spendArgs(tree, [crafted(tree, 5n, mode2Asset)], 5n, mode2Asset) });
  await rejects({ ...m2.input, assetMode: 2, assetParam: MARKET, s: 1 });
  // A non-binary s, against a note of that asset.
  const s2 = await spendWitness(spendArgs(tree, [crafted(tree, 5n, side2)], 5n, side2));
  await rejects({ ...s2.input, assetMode: 1, assetParam: MARKET, s: 2 });
});

test("a proof is bound to its public inputs and extData", async () => {
  const { tree, a } = pool();
  const p = await proveWithdraw({ tree, inputs: [{ keys, note: a }], keys, exitAmount: 1_000n, changeBlinding: blinding(keys, 2), pool: POOL, relayer: RELAYER, recipient: RECIPIENT, fee: 1n, artifacts: SPEND });
  await verified(p, SPEND_VK);
  const stolen = await extDataHash({ ...p.extData, recipient: RELAYER });
  for (const [i, v] of [[6, 999_999n], [7, stolen], [0, ZEROS[20]]] as const) {
    const signals = [...p.raw.publicSignals];
    signals[i] = v.toString();
    assert.equal(await snarkjs.groth16.verify(SPEND_VK, signals, p.raw.proof), false, `signal ${i}`);
  }
});
