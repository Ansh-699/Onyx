// Keys, notes, assets, nullifiers and extDataHash for the Onyx shielded pool.
// Every hash here must match circuits/src/lib.circom and the on-chain
// sol_poseidon syscall (Bn254X5, big-endian), which is circomlib Poseidon.
import { poseidon1, poseidon2, poseidon3 } from "poseidon-lite";

/** BN254 scalar field order (the circuit field). */
export const P = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
export const U64_MAX = (1n << 64n) - 1n;

/** Asset ids. USDC is the constant 1; bet and WIN assets are hashes. */
export const USDC = 1n;
export const betAsset = (market: bigint, side: bigint): bigint => poseidon3([2n, market, side]);
export const winAsset = (market: bigint): bigint => poseidon2([3n, market]);

/** The wallet signs this once; the signature is the root of every note key. */
export const KEY_MESSAGE =
  "Onyx shielded pool key v1\n\nSigning this derives the private key for your Onyx notes. Only sign it on the Onyx site.";

export const bytesToBig = (b: Uint8Array): bigint => b.reduce((acc, x) => (acc << 8n) | BigInt(x), 0n);

export function bigToBytes(v: bigint, len = 32): Uint8Array {
  if (v < 0n || v >> BigInt(8 * len) !== 0n) throw new Error(`value does not fit in ${len} bytes`);
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--, v >>= 8n) out[i] = Number(v & 0xffn);
  return out;
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(data)));
}

export interface Keys {
  sk: bigint;
  pk: bigint;
}

export const keysFromSk = (sk: bigint): Keys => ({ sk, pk: poseidon1([sk]) });

/** sk = sha256(signature over KEY_MESSAGE) mod p. Ed25519 signatures are
 *  deterministic, so the same wallet always gets the same key. */
export async function keysFromSignature(signature: Uint8Array): Promise<Keys> {
  return keysFromSk(bytesToBig(await sha256(signature)) % P);
}

/** Blinding for the note at `counter`. Walking counters 0.. recovers every
 *  note of a key from public data alone (see `scan`). */
export const blinding = (keys: Keys, counter: number): bigint => poseidon2([keys.sk, BigInt(counter)]);
export const inner = (pk: bigint, blinding: bigint): bigint => poseidon2([pk, blinding]);
export const commitment = (amount: bigint, asset: bigint, inner: bigint): bigint => poseidon3([amount, asset, inner]);
export const nullifier = (sk: bigint, commitment: bigint, index: number): bigint => poseidon3([sk, commitment, BigInt(index)]);

/** A note the holder can spend: everything except sk, which comes from Keys. */
export interface Note {
  amount: bigint;
  asset: bigint;
  blinding: bigint;
  /** Leaf index in the pool tree, once inserted. */
  index?: number;
}

export const noteInner = (keys: Keys, n: Note): bigint => inner(keys.pk, n.blinding);
export const noteCommitment = (keys: Keys, n: Note): bigint => commitment(n.amount, n.asset, noteInner(keys, n));

export function noteNullifier(keys: Keys, n: Note): bigint {
  if (n.index === undefined) throw new Error("note has no leaf index yet");
  return nullifier(keys.sk, noteCommitment(keys, n), n.index);
}

const NOTE_PREFIX = "onyxnote1:";
const NO_INDEX = 0xffffffff;

/** amount u64 || asset 32 || blinding 32 || index u32 (0xffffffff = none), hex. */
export function encodeNote(n: Note): string {
  const b = new Uint8Array(76);
  b.set(bigToBytes(n.amount, 8), 0);
  b.set(bigToBytes(n.asset), 8);
  b.set(bigToBytes(n.blinding), 40);
  b.set(bigToBytes(BigInt(n.index ?? NO_INDEX), 4), 72);
  return NOTE_PREFIX + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export function decodeNote(s: string): Note {
  if (!s.startsWith(NOTE_PREFIX) || s.length !== NOTE_PREFIX.length + 152) throw new Error("not an onyx note");
  const hex = s.slice(NOTE_PREFIX.length);
  const b = Uint8Array.from(hex.match(/../g)!, (h) => parseInt(h, 16));
  const index = Number(bytesToBig(b.subarray(72, 76)));
  return {
    amount: bytesToBig(b.subarray(0, 8)),
    asset: bytesToBig(b.subarray(8, 40)),
    blinding: bytesToBig(b.subarray(40, 72)),
    index: index === NO_INDEX ? undefined : index,
  };
}

/**
 * Find this key's notes among the pool's leaves. `guesses` are the
 * (amount, asset) pairs public data allows for (deposit amounts, bet stakes x
 * both sides, payouts); counters 0..maxCounter are tried against each.
 */
export function scan(
  keys: Keys,
  leaves: bigint[],
  guesses: { amount: bigint; asset: bigint }[],
  maxCounter: number,
): Note[] {
  const at = new Map(leaves.map((leaf, i) => [leaf, i]));
  const found: Note[] = [];
  for (let c = 0; c <= maxCounter; c++) {
    const b = blinding(keys, c);
    const inn = inner(keys.pk, b);
    for (const g of guesses) {
      const index = at.get(commitment(g.amount, g.asset, inn));
      if (index !== undefined) found.push({ amount: g.amount, asset: g.asset, blinding: b, index });
    }
  }
  return found;
}

/** Action tags bound into extDataHash so one proof cannot serve another action. */
export const ACTION = { bet: 0, withdraw: 1, register: 2, redeem: 3, refund: 4 } as const;

export interface ExtData {
  action: number;
  /** Pool account address. */
  pool: Uint8Array;
  market: bigint;
  /** USDC token account paid by a withdraw; zeros otherwise. */
  recipient: Uint8Array;
  /** Relayer's USDC token account that receives `fee`; zeros for none. */
  relayer: Uint8Array;
  fee: bigint;
  /** `inner` of the note the program mints (register, redeem, refund); 0 otherwise. */
  mintInner: bigint;
}

export const EXT_DATA_LEN = 145;

/** action u8 || pool 32 || market u64 BE || recipient 32 || relayer 32 || fee u64 BE || mintInner 32 BE */
export function extDataBytes(e: ExtData): Uint8Array {
  if (e.pool.length !== 32 || e.recipient.length !== 32 || e.relayer.length !== 32) throw new Error("addresses are 32 bytes");
  if (e.mintInner >= P) throw new Error("mintInner is not a field element");
  const b = new Uint8Array(EXT_DATA_LEN);
  b[0] = e.action;
  b.set(e.pool, 1);
  b.set(bigToBytes(e.market, 8), 33);
  b.set(e.recipient, 41);
  b.set(e.relayer, 73);
  b.set(bigToBytes(e.fee, 8), 105);
  b.set(bigToBytes(e.mintInner), 113);
  return b;
}

/** sha256(extDataBytes) with the top three bits cleared, so it is < 2^253 < p. */
export async function extDataHash(e: ExtData): Promise<bigint> {
  const h = await sha256(extDataBytes(e));
  h[0] &= 0x1f;
  return bytesToBig(h);
}
