/// <reference path="./snarkjs.d.ts" />
// Witness building, snarkjs proving, and the groth16-solana byte format.
import * as snarkjs from "snarkjs";

import {
  ACTION,
  P,
  USDC,
  betAsset,
  bigToBytes,
  bytesToBig,
  extDataHash,
  inner,
  keysFromSk,
  noteCommitment,
  noteNullifier,
  winAsset,
  type ExtData,
  type Keys,
  type Note,
} from "./note.ts";
import { DEPTH, MerkleTree } from "./tree.ts";

/** BN254 base field order: proof points live here. */
export const Q = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;

/** wasm and zkey: file paths in node, URLs or bytes in the browser. */
export interface Artifacts {
  wasm: string | Uint8Array;
  zkey: string | Uint8Array;
}

/** A note to spend, with the key that owns it. */
export interface Spendable {
  keys: Keys;
  note: Note;
}

export interface SolanaProof {
  /** -A as x || y, 64 bytes big-endian. groth16-solana expects A negated. */
  a: Uint8Array;
  /** B as x.c1 || x.c0 || y.c1 || y.c0, 128 bytes. */
  b: Uint8Array;
  c: Uint8Array;
}

export interface Proved {
  proof: SolanaProof;
  /** Public inputs in circuit order, 32-byte big-endian each. */
  publicInputs: Uint8Array[];
  publicSignals: bigint[];
  nullifiers: [bigint, bigint];
  extData: ExtData;
  /** Raw snarkjs output, for snarkjs.groth16.verify. */
  raw: { proof: unknown; publicSignals: string[] };
}

const randomField = (): bigint => bytesToBig(globalThis.crypto.getRandomValues(new Uint8Array(32))) % P;

/** A zero-amount input with a fresh random key: the circuit skips its root check. */
function dummy(asset: bigint): Spendable {
  return { keys: keysFromSk(randomField()), note: { amount: 0n, asset, blinding: randomField(), index: 0 } };
}

function inputWitness(tree: MerkleTree, inputs: Spendable[], asset: bigint) {
  if (inputs.length > 2) throw new Error("at most two inputs");
  const all = [...inputs, ...Array.from({ length: 2 - inputs.length }, () => dummy(asset))];
  for (const { note } of inputs) {
    if (note.asset !== asset) throw new Error("inputs must share one asset");
    if (note.index === undefined) throw new Error("input note has no leaf index");
  }
  return {
    all,
    nullifiers: all.map(({ keys, note }) => noteNullifier(keys, note)) as [bigint, bigint],
    witness: {
      inSk: all.map(({ keys }) => keys.sk),
      inAmount: all.map(({ note }) => note.amount),
      inBlinding: all.map(({ note }) => note.blinding),
      inIndex: all.map(({ note }) => note.index!),
      inPath: all.map(({ note }) => (note.amount === 0n ? Array(DEPTH).fill(0n) : tree.path(note.index!))),
    },
  };
}

export function toSolanaProof(proof: { pi_a: string[]; pi_b: string[][]; pi_c: string[] }): SolanaProof {
  if (proof.pi_a[2] !== "1" || proof.pi_c[2] !== "1" || proof.pi_b[2][0] !== "1" || proof.pi_b[2][1] !== "0") {
    throw new Error("expected affine snarkjs proof");
  }
  const [ax, ay] = proof.pi_a.map(BigInt);
  const [[bx0, bx1], [by0, by1]] = proof.pi_b.map((p) => p.map(BigInt));
  const [cx, cy] = proof.pi_c.map(BigInt);
  const cat = (...v: bigint[]) => {
    const out = new Uint8Array(32 * v.length);
    v.forEach((x, i) => out.set(bigToBytes(x), 32 * i));
    return out;
  };
  return { a: cat(ax, (Q - ay) % Q), b: cat(bx1, bx0, by1, by0), c: cat(cx, cy) };
}

/** a || b || c, 256 bytes: the layout the shield program reads. */
export const proofBytes = (p: SolanaProof): Uint8Array => {
  const out = new Uint8Array(256);
  out.set(p.a, 0);
  out.set(p.b, 64);
  out.set(p.c, 192);
  return out;
};

export async function prove(input: Record<string, unknown>, artifacts: Artifacts, extData: ExtData, nullifiers: [bigint, bigint]): Promise<Proved> {
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, artifacts.wasm, artifacts.zkey);
  const signals = publicSignals.map(BigInt);
  return {
    proof: toSolanaProof(proof),
    publicInputs: signals.map((s: bigint) => bigToBytes(s)),
    publicSignals: signals,
    nullifiers,
    extData,
    raw: { proof, publicSignals },
  };
}

export interface BetArgs {
  tree: MerkleTree;
  /** One or two USDC notes. */
  inputs: Spendable[];
  /** Owner of the bet and change notes. */
  keys: Keys;
  market: bigint;
  side: 0 | 1;
  stake: bigint;
  fee: bigint;
  betBlinding: bigint;
  changeBlinding: bigint;
  pool: Uint8Array;
  relayer: Uint8Array;
  artifacts: Artifacts;
}

/** Public: root, nullifier[2], outCommitment[2] (bet, change), market, stake, fee, extDataHash. */
export async function proveBet(a: BetArgs): Promise<Proved & { bet: Note; change: Note }> {
  const w = await betWitness(a);
  return { ...(await prove(w.input, a.artifacts, w.extData, w.nullifiers)), bet: w.bet, change: w.change };
}

/** The full circuit input for a bet, before proving. */
export async function betWitness(a: Omit<BetArgs, "artifacts">) {
  const { nullifiers, witness } = inputWitness(a.tree, a.inputs, USDC);
  const total = witness.inAmount.reduce((x, y) => x + y, 0n);
  const changeAmount = total - a.stake - a.fee;
  if (changeAmount < 0n) throw new Error("inputs do not cover stake + fee");
  const bet: Note = { amount: a.stake, asset: betAsset(a.market, BigInt(a.side)), blinding: a.betBlinding };
  const change: Note = { amount: changeAmount, asset: USDC, blinding: a.changeBlinding };
  const extData: ExtData = {
    action: ACTION.bet,
    pool: a.pool,
    market: a.market,
    recipient: new Uint8Array(32),
    relayer: a.relayer,
    fee: a.fee,
    mintInner: 0n,
  };
  const input = {
    root: a.tree.root(),
    nullifier: nullifiers,
    outCommitment: [noteCommitment(a.keys, bet), noteCommitment(a.keys, change)],
    market: a.market,
    stake: a.stake,
    fee: a.fee,
    extDataHash: await extDataHash(extData),
    ...witness,
    side: a.side,
    betInner: inner(a.keys.pk, a.betBlinding),
    changeAmount,
    changeInner: inner(a.keys.pk, a.changeBlinding),
  };
  return { input, extData, nullifiers, bet, change };
}

export interface SpendArgs {
  tree: MerkleTree;
  inputs: Spendable[];
  /** Owner of the change note. */
  keys: Keys;
  /** 0: asset = assetParam. 1: asset = betAsset(assetParam, s), s private. */
  assetMode: 0 | 1;
  assetParam: bigint;
  s?: 0 | 1;
  exitAmount: bigint;
  changeBlinding: bigint;
  extData: ExtData;
  artifacts: Artifacts;
}

/** Public: root, nullifier[2], outCommitment, assetMode, assetParam, exitAmount, extDataHash. */
export async function proveSpend(a: SpendArgs): Promise<Proved & { change: Note }> {
  const w = await spendWitness(a);
  return { ...(await prove(w.input, a.artifacts, a.extData, w.nullifiers)), change: w.change };
}

/** The full circuit input for a spend, before proving. */
export async function spendWitness(a: Omit<SpendArgs, "artifacts">) {
  const s = a.s ?? 0;
  const asset = a.assetMode === 0 ? a.assetParam : betAsset(a.assetParam, BigInt(s));
  const { nullifiers, witness } = inputWitness(a.tree, a.inputs, asset);
  const outAmount = witness.inAmount.reduce((x, y) => x + y, 0n) - a.exitAmount;
  if (outAmount < 0n) throw new Error("inputs do not cover exitAmount");
  const change: Note = { amount: outAmount, asset, blinding: a.changeBlinding };
  const input = {
    root: a.tree.root(),
    nullifier: nullifiers,
    outCommitment: noteCommitment(a.keys, change),
    assetMode: a.assetMode,
    assetParam: a.assetParam,
    exitAmount: a.exitAmount,
    extDataHash: await extDataHash(a.extData),
    ...witness,
    s,
    outAmount,
    outInner: inner(a.keys.pk, a.changeBlinding),
  };
  return { input, nullifiers, change };
}

interface ActionBase {
  tree: MerkleTree;
  inputs: Spendable[];
  keys: Keys;
  exitAmount: bigint;
  changeBlinding: bigint;
  pool: Uint8Array;
  relayer: Uint8Array;
  fee: bigint;
  artifacts: Artifacts;
}

const ZERO32 = new Uint8Array(32);

/** USDC out of the pool to `recipient` (a USDC token account). */
export function proveWithdraw(a: ActionBase & { recipient: Uint8Array }) {
  return proveSpend({
    ...a,
    assetMode: 0,
    assetParam: USDC,
    extData: { action: ACTION.withdraw, pool: a.pool, market: 0n, recipient: a.recipient, relayer: a.relayer, fee: a.fee, mintInner: 0n },
  });
}

/** For the notes the program mints: the holder's inner at `mintBlinding`. */
interface Minting {
  market: bigint;
  mintBlinding: bigint;
}

const mintExt = (action: number, a: ActionBase & Minting): ExtData => ({
  action,
  pool: a.pool,
  market: a.market,
  recipient: ZERO32,
  relayer: a.relayer,
  fee: a.fee,
  mintInner: inner(a.keys.pk, a.mintBlinding),
});

/** Spend winning bet notes; the program mints a WIN note of exitAmount. */
export function proveRegister(a: ActionBase & Minting & { outcome: 0 | 1 }) {
  return proveSpend({ ...a, assetMode: 0, assetParam: betAsset(a.market, BigInt(a.outcome)), extData: mintExt(ACTION.register, a) });
}

/** Spend WIN notes; the program mints the USDC payout note. */
export function proveRedeem(a: ActionBase & Minting) {
  return proveSpend({ ...a, assetMode: 0, assetParam: winAsset(a.market), extData: mintExt(ACTION.redeem, a) });
}

/** Spend bet notes of a void or winnerless market without revealing the side. */
export function proveRefund(a: ActionBase & Minting & { side: 0 | 1 }) {
  return proveSpend({ ...a, assetMode: 1, assetParam: a.market, s: a.side, extData: mintExt(ACTION.refund, a) });
}
