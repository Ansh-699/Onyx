// Accounts, instructions and logs of the shield program (programs/shield).
// Layouts mirror programs/shield/src/lib.rs; a Rust const-assert pins the sizes.
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { Buffer } from "buffer";

import { bigToBytes, bytesToBig } from "./note.ts";
import type { Proved } from "./prove.ts";

export const SHIELD_PROGRAM_ID = new PublicKey("9BtnRvCtCWWQMmAwNSdS8sArDwDsqm828sVMnry7QKv8");
export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
/** The zero address: "no relayer" in extData and in the relayer account slot. */
export const NO_RELAYER = SystemProgram.programId;

export const IX = {
  initPool: 10,
  deposit: 11,
  withdraw: 12,
  openMarket: 13,
  bet: 14,
  resolve: 15,
  void: 16,
  register: 17,
  finalize: 18,
  redeem: 19,
  refund: 20,
  setPause: 21,
} as const;

/** Program error codes (ProgramError::Custom). */
export const ERR: Record<number, string> = {
  1: "bad instruction data",
  2: "proof rejected",
  3: "not a field element",
  4: "pool paused",
  5: "unauthorized",
  6: "wrong account",
  7: "unknown or expired Merkle root",
  8: "note already spent",
  9: "amount not allowed",
  10: "fee too high or no relayer",
  11: "market is not in the right state",
  12: "too early",
  13: "too late",
  14: "market parameters do not match",
  15: "tree full",
  16: "arithmetic",
};

export const MARKET_STATE = ["open", "resolved", "finalized", "void"] as const;
export const CMP = { atLeast: 0, below: 1 } as const;

/** Recommended compute limit for proof instructions (measured ~170k; see docs/SHIELD.md). */
export const PROOF_CU = 400_000;

const pda = (...seeds: (Uint8Array | Buffer)[]) => PublicKey.findProgramAddressSync(seeds, SHIELD_PROGRAM_ID)[0];
const le64 = (v: bigint | number) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(BigInt.asIntN(64, BigInt(v)));
  return b;
};

export const configPda = () => pda(Buffer.from("config"));
export const poolPda = () => pda(Buffer.from("pool"));
export const vaultPda = () => pda(Buffer.from("vault"));
export const marketPda = (index: bigint | number) => pda(Buffer.from("market"), le64(index));
export const nullifierPda = (n: bigint) => pda(Buffer.from("nullifier"), bigToBytes(n));

// ---------- accounts ----------

const u64 = (d: Uint8Array, o: number) => Buffer.from(d.buffer, d.byteOffset, d.byteLength).readBigUInt64LE(o);
const i64 = (d: Uint8Array, o: number) => Buffer.from(d.buffer, d.byteOffset, d.byteLength).readBigInt64LE(o);
const key = (d: Uint8Array, o: number) => new PublicKey(d.subarray(o, o + 32));

export interface Config {
  paused: boolean;
  admin: PublicKey;
  guardian: PublicKey;
  resolver: PublicKey;
  usdcMint: PublicKey;
  vault: PublicKey;
  denominations: bigint[];
  stakes: bigint[];
  maxFee: bigint;
  claimWindow: bigint;
  voidGrace: bigint;
  marketCount: bigint;
}

export function decodeConfig(d: Uint8Array): Config {
  if (d.length !== 264 || d[0] !== 1) throw new Error("not a shield config account");
  const four = (o: number) => [0, 1, 2, 3].map((i) => u64(d, o + 8 * i)).filter((x) => x > 0n);
  return {
    paused: d[2] === 1,
    admin: key(d, 8),
    guardian: key(d, 40),
    resolver: key(d, 72),
    usdcMint: key(d, 104),
    vault: key(d, 136),
    denominations: four(168),
    stakes: four(200),
    maxFee: u64(d, 232),
    claimWindow: i64(d, 240),
    voidGrace: i64(d, 248),
    marketCount: u64(d, 256),
  };
}

export interface PoolState {
  nextIndex: bigint;
  root: bigint;
  roots: bigint[];
}

export function decodePool(d: Uint8Array): PoolState {
  if (d.length !== 2712 || d[0] !== 2) throw new Error("not a shield pool account");
  const rootPos = Number(u64(d, 16));
  const roots = Array.from({ length: 64 }, (_, i) => bytesToBig(d.subarray(664 + 32 * i, 696 + 32 * i)));
  return { nextIndex: u64(d, 8), root: roots[rootPos], roots: roots.filter((r) => r !== 0n) };
}

export interface MarketState {
  index: bigint;
  state: (typeof MARKET_STATE)[number];
  outcome: 0 | 1;
  comparator: number;
  coingeckoId: string;
  /** USD x 1e9. */
  strike: bigint;
  closeTs: bigint;
  deadlineTs: bigint;
  resolver: PublicKey;
  paramsHash: Uint8Array;
  claimWindow: bigint;
  voidGrace: bigint;
  totalPool: bigint;
  winningStake: bigint;
  paidOut: bigint;
  resolvedPrice: bigint;
  claimEnd: bigint;
}

export function decodeMarket(d: Uint8Array): MarketState {
  if (d.length !== 192 || d[0] !== 3) throw new Error("not a shield market account");
  const id = d.subarray(16, 48);
  return {
    state: MARKET_STATE[d[2]],
    outcome: d[3] as 0 | 1,
    comparator: d[4],
    index: u64(d, 8),
    coingeckoId: new TextDecoder().decode(id.subarray(0, id.indexOf(0) === -1 ? 32 : id.indexOf(0))),
    strike: u64(d, 48),
    closeTs: i64(d, 56),
    deadlineTs: i64(d, 64),
    resolver: key(d, 72),
    paramsHash: d.slice(104, 136),
    claimWindow: i64(d, 136),
    voidGrace: i64(d, 144),
    totalPool: u64(d, 152),
    winningStake: u64(d, 160),
    paidOut: u64(d, 168),
    resolvedPrice: u64(d, 176),
    claimEnd: i64(d, 184),
  };
}

/** sha256 over the market terms; resolve must carry exactly this. */
export async function paramsHash(m: { coingeckoId: string; comparator: number; strike: bigint; closeTs: bigint; deadlineTs: bigint; resolver: PublicKey }) {
  const b = Buffer.concat([coingeckoIdBytes(m.coingeckoId), Buffer.from([m.comparator]), le64(m.strike), le64(m.closeTs), le64(m.deadlineTs), m.resolver.toBuffer()]);
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", b));
}

export function coingeckoIdBytes(id: string): Buffer {
  const b = Buffer.alloc(32);
  const raw = Buffer.from(id, "ascii");
  if (raw.length === 0 || raw.length > 32) throw new Error("coingecko id must be 1..32 ASCII bytes");
  raw.copy(b);
  return b;
}

// ---------- instructions ----------

const ix = (keys: [PublicKey, boolean, boolean][], data: Buffer) =>
  new TransactionInstruction({
    programId: SHIELD_PROGRAM_ID,
    keys: keys.map(([pubkey, isSigner, isWritable]) => ({ pubkey, isSigner, isWritable })),
    data,
  });

export interface InitArgs {
  admin: PublicKey;
  usdcMint: PublicKey;
  guardian: PublicKey;
  resolver: PublicKey;
  denominations: bigint[];
  stakes: bigint[];
  maxFee: bigint;
  claimWindow: bigint;
  voidGrace: bigint;
}

const four = (v: bigint[]) => Buffer.concat([0, 1, 2, 3].map((i) => le64(v[i] ?? 0n)));

export const initPoolIx = (a: InitArgs) =>
  ix(
    [
      [a.admin, true, true],
      [configPda(), false, true],
      [poolPda(), false, true],
      [vaultPda(), false, true],
      [a.usdcMint, false, false],
      [SystemProgram.programId, false, false],
      [TOKEN_PROGRAM_ID, false, false],
    ],
    Buffer.concat([Buffer.from([IX.initPool]), a.guardian.toBuffer(), a.resolver.toBuffer(), four(a.denominations), four(a.stakes), le64(a.maxFee), le64(a.claimWindow), le64(a.voidGrace)]),
  );

/** `inner` = inner(pk, blinding) of the note to create; the program builds the commitment. */
export const depositIx = (user: PublicKey, userToken: PublicKey, amount: bigint, innerValue: bigint) =>
  ix(
    [
      [user, true, false],
      [userToken, false, true],
      [configPda(), false, false],
      [poolPda(), false, true],
      [vaultPda(), false, true],
      [TOKEN_PROGRAM_ID, false, false],
    ],
    Buffer.concat([Buffer.from([IX.deposit]), le64(amount), bigToBytes(innerValue)]),
  );

export const openMarketIx = (admin: PublicKey, index: bigint, m: { coingeckoId: string; comparator: number; strike: bigint; closeTs: bigint; deadlineTs: bigint }) =>
  ix(
    [
      [admin, true, true],
      [configPda(), false, true],
      [marketPda(index), false, true],
      [SystemProgram.programId, false, false],
    ],
    Buffer.concat([Buffer.from([IX.openMarket]), coingeckoIdBytes(m.coingeckoId), Buffer.from([m.comparator]), le64(m.strike), le64(m.closeTs), le64(m.deadlineTs)]),
  );

export const resolveIx = (resolver: PublicKey, index: bigint, price: bigint, hash: Uint8Array) =>
  ix(
    [
      [resolver, true, false],
      [marketPda(index), false, true],
    ],
    Buffer.concat([Buffer.from([IX.resolve]), le64(price), Buffer.from(hash)]),
  );

export const voidIx = (index: bigint) => ix([[marketPda(index), false, true]], Buffer.from([IX.void]));
export const finalizeIx = (index: bigint) => ix([[marketPda(index), false, true]], Buffer.from([IX.finalize]));
export const setPauseIx = (signer: PublicKey, paused: boolean) =>
  ix(
    [
      [signer, true, false],
      [configPda(), false, true],
    ],
    Buffer.from([IX.setPause, paused ? 1 : 0]),
  );

/** The account list shared by bet and the spend actions. `target` = market, or the withdraw recipient. */
function proofKeys(payer: PublicKey, relayerToken: PublicKey, nullifiers: [bigint, bigint], target: PublicKey): [PublicKey, boolean, boolean][] {
  return [
    [payer, true, true],
    [configPda(), false, false],
    [poolPda(), false, true],
    [vaultPda(), false, true],
    [relayerToken, false, !relayerToken.equals(NO_RELAYER)],
    [nullifierPda(nullifiers[0]), false, true],
    [nullifierPda(nullifiers[1]), false, true],
    [SystemProgram.programId, false, false],
    [TOKEN_PROGRAM_ID, false, false],
    [target, false, true],
  ];
}

const relayerKey = (p: Proved) => new PublicKey(p.extData.relayer);

/** Instruction data of a bet: proof | root | null0 | null1 | out0 | out1 | stake u64 | fee u64. */
export function betData(p: Proved): Buffer {
  const s = p.publicInputs;
  return Buffer.concat([Buffer.from([IX.bet]), p.proof.a, p.proof.b, p.proof.c, s[0], s[1], s[2], s[3], s[4], le64(p.publicSignals[6]), le64(p.publicSignals[7])]);
}

export const betIx = (payer: PublicKey, p: Proved) =>
  ix(proofKeys(payer, relayerKey(p), p.nullifiers, marketPda(p.extData.market)), betData(p));

const SPEND_TAG = { 1: IX.withdraw, 2: IX.register, 3: IX.redeem, 4: IX.refund } as Record<number, number>;

/** proof | root | null0 | null1 | out | exit u64 | fee u64 | mint_inner 32. */
export function spendData(p: Proved): Buffer {
  const s = p.publicInputs;
  const tag = SPEND_TAG[p.extData.action];
  if (tag === undefined) throw new Error("not a spend action");
  return Buffer.concat([Buffer.from([tag]), p.proof.a, p.proof.b, p.proof.c, s[0], s[1], s[2], s[3], le64(p.publicSignals[6]), le64(p.extData.fee), bigToBytes(p.extData.mintInner)]);
}

/** withdraw, register, redeem or refund, from the proof's extData. */
export function spendIx(payer: PublicKey, p: Proved): TransactionInstruction {
  return ix(proofKeys(payer, relayerKey(p), p.nullifiers, proofTarget(p)), spendData(p));
}

/** The last account of a proof instruction: the market, or the withdraw recipient. */
export const proofTarget = (p: Proved) => (p.extData.action === 1 ? new PublicKey(p.extData.recipient) : marketPda(p.extData.market));

export const PROOF_DATA_LEN = 433;

/** Rebuild a bet or spend instruction from its raw data, as a relayer does:
 *  nullifiers come from the data, the relayer token account is the relayer's own. */
export function proofIxFromData(payer: PublicKey, data: Uint8Array, relayerToken: PublicKey, target: PublicKey): TransactionInstruction {
  if (data.length !== PROOF_DATA_LEN || ![IX.bet, IX.withdraw, IX.register, IX.redeem, IX.refund].includes(data[0] as 14)) throw new Error("not a shield proof instruction");
  const at = 1 + 256 + 32;
  const nullifiers: [bigint, bigint] = [bytesToBig(data.subarray(at, at + 32)), bytesToBig(data.subarray(at + 32, at + 64))];
  return ix(proofKeys(payer, relayerToken, nullifiers, target), Buffer.from(data));
}

/** The relayer fee written in a proof instruction's data (bound by the proof). */
export function proofFee(data: Uint8Array): bigint {
  const at = 1 + 256 + (data[0] === IX.bet ? 160 : 128) + 8;
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).readBigUInt64LE(at);
}

export const computeBudgetIx = (units = PROOF_CU) => ComputeBudgetProgram.setComputeUnitLimit({ units });

// ---------- logs ----------

/** Leaves from a transaction's logs: `Program data: <"leaf"> <index u64 LE> <commitment>`.
 *  Only lines logged while the shield program itself is executing count; any
 *  other program in the transaction could print a look-alike line. */
export function leavesFromLogs(logs: readonly string[]): { index: number; commitment: bigint }[] {
  const out: { index: number; commitment: bigint }[] = [];
  const stack: string[] = [];
  const id = SHIELD_PROGRAM_ID.toBase58();
  for (const line of logs) {
    const call = /^Program (\w+) (invoke \[\d+\]|success|failed)/.exec(line);
    if (call) {
      if (call[2].startsWith("invoke")) stack.push(call[1]);
      else stack.pop();
      continue;
    }
    if (!line.startsWith("Program data: ") || stack.at(-1) !== id) continue;
    const parts = line.slice(14).split(" ").map((x) => Buffer.from(x, "base64"));
    if (parts.length !== 3 || parts[0].toString() !== "leaf" || parts[1].length !== 8 || parts[2].length !== 32) continue;
    out.push({ index: Number(parts[1].readBigUInt64LE(0)), commitment: bytesToBig(parts[2]) });
  }
  return out;
}
