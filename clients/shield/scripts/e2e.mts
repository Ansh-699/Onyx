// End to end on a local solana-test-validator with the built program and a
// local USDC mint: two users deposit, bet on both sides through a relayer,
// the resolver posts a price, the winner registers, the market finalizes, the
// winner redeems, and both withdraw to fresh wallets. Real proofs throughout.
// Notes are found by scanning the public leaf list, as the web page does.
//
//   cargo build-sbf (programs/shield) first, then:
//   node clients/shield/scripts/e2e.mts            spawn a validator, stop it at the end
//   node clients/shield/scripts/e2e.mts --keep     leave it running for observer.mts / bruteforce.mts
//   SHIELD_RPC=http://127.0.0.1:8899 node ...      use a validator you started
import { spawn } from "node:child_process";
import { createPrivateKey, sign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createAssociatedTokenAccountIdempotentInstruction, createMint, getAccount, getAssociatedTokenAddressSync, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, sendAndConfirmTransaction, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { Buffer } from "buffer";

import { blinding, inner, KEY_MESSAGE, keysFromSignature, type Keys } from "../src/note.ts";
import { betData, CMP, configPda, decodeMarket, depositIx, finalizeIx, initPoolIx, marketPda, nullifierPda, openMarketIx, paramsHash, poolPda, proofIxFromData, proofTarget, resolveIx, SHIELD_PROGRAM_ID, spendData, vaultPda } from "../src/program.ts";
import { proveBet, proveRedeem, proveRegister, proveWithdraw, type Artifacts, type Proved } from "../src/prove.ts";
import { fetchNullifiers, relayIx, RelayError, syncLeaves } from "../src/relay.ts";
import { MerkleTree } from "../src/tree.ts";
import { ownedNullifier, scanWallet, type OwnedNote, type ScanContext } from "../src/wallet.ts";

const root = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const art = (c: string): Artifacts => ({ wasm: root(`app/public/zk/${c}.wasm`), zkey: root(`app/public/zk/${c}.zkey`) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const USD = 1_000_000n;
const LEDGER = "/tmp/onyx-shield-ledger";

// ---------- validator ----------
let validator: ReturnType<typeof spawn> | undefined;
const url = process.env.SHIELD_RPC ?? "http://127.0.0.1:8899";
if (!process.env.SHIELD_RPC) {
  mkdirSync(LEDGER, { recursive: true });
  validator = spawn("solana-test-validator", ["--reset", "--quiet", "--ledger", LEDGER, "--bpf-program", SHIELD_PROGRAM_ID.toBase58(), root("target/deploy/onyx_shield.so")], { stdio: "ignore", detached: process.argv.includes("--keep") });
  writeFileSync("/tmp/onyx-shield-validator.pid", String(validator.pid));
}
const conn = new Connection(url, "confirmed");
for (let i = 0; ; i++) {
  try {
    await conn.getLatestBlockhash();
    break;
  } catch {
    if (i > 120) throw new Error("validator did not start");
    await sleep(500);
  }
}

const metrics: Record<string, { proveMs: number[]; cu: number[]; bytes: number[] }> = {};
const record = (k: string, m: { proveMs?: number; cu?: number | null; bytes?: number }) => {
  const e = (metrics[k] ??= { proveMs: [], cu: [], bytes: [] });
  if (m.proveMs !== undefined) e.proveMs.push(m.proveMs);
  if (m.cu != null) e.cu.push(m.cu);
  if (m.bytes !== undefined) e.bytes.push(m.bytes);
};

async function fund(k: PublicKey, sol: number) {
  const sig = await conn.requestAirdrop(k, sol * LAMPORTS_PER_SOL);
  await conn.confirmTransaction(sig, "confirmed");
}
const send = (ixs: TransactionInstruction[], ...signers: Keypair[]) => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), signers, { commitment: "confirmed" });
const chainTime = async () => (await conn.getBlockTime(await conn.getSlot("confirmed")))!;

/** Retry `f` while the program says it is too early (the validator clock trails the wall clock). */
async function whenAllowed<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (!(e instanceof RelayError) || e.message !== "too early" || i > 120) throw e;
      await sleep(1000);
    }
  }
}

// ---------- setup ----------
const [admin, resolver, relayer, guardian, alice, bob] = Array.from({ length: 6 }, () => Keypair.generate());
await Promise.all([admin, resolver, relayer, alice, bob].map((k) => fund(k.publicKey, 10)));
const mint = await createMint(conn, admin, admin.publicKey, null, 6);
const relayerToken = (await getOrCreateAssociatedTokenAccount(conn, relayer, mint, relayer.publicKey)).address;
const fee = 10_000n; // 0.01 USDC per relayed action

const cfg = { denominations: [10n * USD, 100n * USD], stakes: [5n * USD, 10n * USD], maxFee: USD / 4n, claimWindow: 15n, voidGrace: 120n };
await send([initPoolIx({ admin: admin.publicKey, usdcMint: mint, guardian: guardian.publicKey, resolver: resolver.publicKey, ...cfg })], admin);

const t0 = await chainTime();
const market = { coingeckoId: "solana", comparator: CMP.atLeast, strike: 150n * 1_000_000_000n, closeTs: BigInt(t0 + 40), deadlineTs: BigInt(t0 + 45) };
await send([openMarketIx(admin.publicKey, 0n, market)], admin);
console.log(`pool ${poolPda().toBase58()}, market 0: solana >= $150 at ${market.deadlineTs}`);

// Each user's key comes from the wallet's ed25519 signature over KEY_MESSAGE, as on the web page.
const ED25519_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const walletKeys = (k: Keypair): Promise<Keys> =>
  keysFromSignature(sign(null, Buffer.from(KEY_MESSAGE), createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, k.secretKey.subarray(0, 32)]), format: "der", type: "pkcs8" })));
const users = await Promise.all(
  [alice, bob].map(async (w) => {
    const ata = await getOrCreateAssociatedTokenAccount(conn, admin, mint, w.publicKey);
    await mintTo(conn, admin, mint, ata.address, admin, 1000n * USD);
    return { wallet: w, ata: ata.address, keys: await walletKeys(w), counter: 0 };
  }),
);

// ---------- state helpers ----------
let index: { leaves: bigint[]; newest?: string } = { leaves: [] };
async function myNotes(u: (typeof users)[number]): Promise<OwnedNote[]> {
  index = await syncLeaves(conn, index);
  const m = decodeMarket((await conn.getAccountInfo(marketPda(0n)))!.data);
  const ctx: ScanContext = { denominations: cfg.denominations, stakes: cfg.stakes, fees: [0n, fee], markets: [{ index: 0n, state: m.state, totalPool: m.totalPool, winningStake: m.winningStake }] };
  const { notes, next } = scanWallet(u.keys, index.leaves, ctx);
  u.counter = Math.max(u.counter, next);
  const spent = new Set(await fetchNullifiers(conn));
  return notes.filter((n) => !spent.has(nullifierPda(ownedNullifier(u.keys, n)).toBase58()));
}
const nextBlinding = async (u: (typeof users)[number]) => blinding(u.keys, u.counter++);

async function relayProof(kind: string, p: Proved, data: Buffer, proveMs: number, extra: TransactionInstruction[] = []) {
  const ix = proofIxFromData(relayer.publicKey, data, relayerToken, proofTarget(p));
  const r = await whenAllowed(() => relayIx(conn, relayer, [...extra, ix]));
  record(kind, { proveMs, cu: r.cu, bytes: r.bytes });
  console.log(`${kind.padEnd(8)} prove ${proveMs} ms, ${r.cu} CU, ${r.bytes} B  ${r.signature.slice(0, 16)}…`);
  return r;
}
async function timed<T>(f: () => Promise<T>): Promise<[T, number]> {
  const t = performance.now();
  const v = await f();
  return [v, Math.round(performance.now() - t)];
}

// ---------- 1. deposits (public: wallet, amount) ----------
for (const u of users) {
  const b = await nextBlinding(u);
  const sig = await send([depositIx(u.wallet.publicKey, u.ata, 10n * USD, inner(u.keys.pk, b))], u.wallet);
  const tx = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  record("deposit", { cu: tx?.meta?.computeUnitsConsumed ?? null, bytes: tx!.transaction.message.serialize().length + 65 });
}
console.log("deposited 10 USDC each");

// ---------- 2. bets: alice YES, bob NO, 5 USDC each, through the relayer ----------
for (const [u, side] of [
  [users[0], 1],
  [users[1], 0],
] as const) {
  const [note] = (await myNotes(u)).filter((n) => n.kind === "usdc");
  const tree = new MerkleTree(index.leaves);
  const betB = await nextBlinding(u);
  const changeB = await nextBlinding(u);
  const [bet, betMs] = await timed(() => proveBet({ tree, inputs: [{ keys: u.keys, note }], keys: u.keys, market: 0n, side, stake: 5n * USD, fee, betBlinding: betB, changeBlinding: changeB, pool: poolPda().toBytes(), relayer: relayerToken.toBytes(), artifacts: art("bet") }));
  await relayProof("bet", bet, betData(bet), betMs);
}

// ---------- 3. resolve after the deadline ----------
const hash = await paramsHash({ ...market, resolver: resolver.publicKey });
const price = 151_250_000_000n; // $151.25: YES wins
for (;;) {
  try {
    await send([resolveIx(resolver.publicKey, 0n, price, hash)], resolver);
    break;
  } catch (e) {
    if (!String(e).includes("0xc")) throw e; // 12 = too early
    await sleep(1000);
  }
}
let m = decodeMarket((await conn.getAccountInfo(marketPda(0n)))!.data);
console.log(`resolved at $${Number(price) / 1e9}: outcome ${m.outcome}, pool ${m.totalPool}, claims until ${m.claimEnd}`);

// ---------- 4. the winner registers ----------
for (const u of users) {
  const wins = (await myNotes(u)).filter((n) => n.kind === "bet" && n.side === m.outcome);
  for (const note of wins) {
    const tree = new MerkleTree(index.leaves);
    const mintB = await nextBlinding(u);
    const changeB = await nextBlinding(u);
    const [p, ms] = await timed(() => proveRegister({ tree, inputs: [{ keys: u.keys, note }], keys: u.keys, exitAmount: note.amount, changeBlinding: changeB, pool: poolPda().toBytes(), relayer: relayerToken.toBytes(), fee, market: 0n, mintBlinding: mintB, outcome: m.outcome, artifacts: art("spend") }));
    await relayProof("register", p, spendData(p), ms);
  }
}

// ---------- 5. finalize after the window ----------
await whenAllowed(() => relayIx(conn, relayer, [finalizeIx(0n)]));
m = decodeMarket((await conn.getAccountInfo(marketPda(0n)))!.data);
console.log(`finalized: payout = floor(stake x ${m.totalPool} / ${m.winningStake})`);

// ---------- 6. redeem WIN notes ----------
for (const u of users) {
  for (const note of (await myNotes(u)).filter((n) => n.kind === "win")) {
    const tree = new MerkleTree(index.leaves);
    const mintB = await nextBlinding(u);
    const changeB = await nextBlinding(u);
    const [p, ms] = await timed(() => proveRedeem({ tree, inputs: [{ keys: u.keys, note }], keys: u.keys, exitAmount: note.amount, changeBlinding: changeB, pool: poolPda().toBytes(), relayer: relayerToken.toBytes(), fee, market: 0n, mintBlinding: mintB, artifacts: art("spend") }));
    await relayProof("redeem", p, spendData(p), ms);
  }
}

// ---------- 7. withdraw every USDC note to a fresh wallet ----------
const payouts: Record<string, bigint> = {};
const truth: { depositor: string; withdrawTo: string }[] = [];
for (const [i, u] of users.entries()) {
  const dest = Keypair.generate().publicKey;
  const destToken = getAssociatedTokenAddressSync(mint, dest);
  const notes = (await myNotes(u)).filter((n) => n.kind === "usdc" && n.amount > 0n).slice(0, 2);
  const total = notes.reduce((a, n) => a + n.amount, 0n);
  const tree = new MerkleTree(index.leaves);
  const changeB = await nextBlinding(u);
  const [p, ms] = await timed(() => proveWithdraw({ tree, inputs: notes.map((note) => ({ keys: u.keys, note })), keys: u.keys, exitAmount: total, changeBlinding: changeB, pool: poolPda().toBytes(), relayer: relayerToken.toBytes(), recipient: destToken.toBytes(), fee, artifacts: art("spend") }));
  // The relayer creates the destination's token account in the same transaction.
  await relayProof("withdraw", p, spendData(p), ms, [createAssociatedTokenAccountIdempotentInstruction(relayer.publicKey, destToken, dest, mint)]);
  payouts[["alice", "bob"][i]] = (await getAccount(conn, destToken)).amount;
  truth.push({ depositor: u.wallet.publicKey.toBase58(), withdrawTo: destToken.toBase58() });
}

// ---------- results ----------
const vault = (await getAccount(conn, vaultPda())).amount;
const relayerEarned = (await getAccount(conn, relayerToken)).amount;
// alice: 10 - 5 - 0.01 change, plus floor(5 x 9.99 / 5) - 0.01 payout, less 0.01 withdraw fee.
const want = { alice: 10n * USD - 5n * USD - fee + ((5n * USD * (10n * USD - fee)) / (5n * USD) - fee) - fee, bob: 10n * USD - 5n * USD - fee - fee };
const ok = payouts.alice === want.alice && payouts.bob === want.bob && vault === 0n && relayerEarned === 6n * fee;
const summary = {
  ok,
  payouts: Object.fromEntries(Object.entries(payouts).map(([k, v]) => [k, v.toString()])),
  want: Object.fromEntries(Object.entries(want).map(([k, v]) => [k, v.toString()])),
  vault: vault.toString(),
  relayerEarned: relayerEarned.toString(),
  leaves: index.leaves.length,
  metrics,
  config: configPda().toBase58(),
};
console.log(JSON.stringify(summary, null, 2));
// Ground truth for observer.mts, and one throwaway local key as bruteforce.mts's positive control.
writeFileSync("/tmp/onyx-shield-e2e.json", JSON.stringify({ ...summary, rpc: url, mint: mint.toBase58(), truth, controlSk: users[0].keys.sk.toString() }, null, 2));
await (globalThis as { curve_bn128?: { terminate(): Promise<void> } }).curve_bn128?.terminate();
if (validator && !process.argv.includes("--keep")) validator.kill();
if (validator && process.argv.includes("--keep")) validator.unref();
process.exit(ok ? 0 : 1);
