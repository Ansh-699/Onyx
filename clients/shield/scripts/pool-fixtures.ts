// Writes programs/shield/tests/fixtures/pool.json: a seeded multi-user run of
// the shielded pool (deposits, bets on three markets, resolve, register,
// finalize, void, redeem, refund, withdraw) with real proofs, plus a shadow
// ledger computed here, independently of the program. tests/pool.rs replays it
// on LiteSVM and checks the vault, the market totals and the final payouts.
//
//   node clients/shield/scripts/pool-fixtures.ts [seed]
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { PublicKey } from "@solana/web3.js";

import { ACTION, USDC, betAsset, bigToBytes, blinding, inner, keysFromSk, noteCommitment, winAsset, type Keys, type Note } from "../src/note.ts";
import { betData, NO_RELAYER, poolPda, spendData } from "../src/program.ts";
import { proveBet, proveRedeem, proveRefund, proveRegister, proveWithdraw, type Proved } from "../src/prove.ts";
import { MerkleTree } from "../src/tree.ts";

const seed = Number(process.argv[2] ?? 7);
let s = seed >>> 0;
const rand = () => ((s = (s + 0x6d2b79f5) >>> 0), ((t) => ((t ^ (t >>> 14)) >>> 0) / 2 ** 32)(Math.imul(s ^ (s >>> 15), 1 | s) ^ (s + Math.imul(s ^ (s >>> 7), 61 | s))));
const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];

const root = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const art = (c: string) => ({ wasm: root(`app/public/zk/${c}.wasm`), zkey: root(`app/public/zk/${c}.zkey`) });
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

const USD = 1_000_000n;
const T0 = 1_000_000n;
const config = { denominations: [10n * USD, 100n * USD], stakes: [5n * USD, 10n * USD], maxFee: USD / 4n, claimWindow: 3600n, voidGrace: 86_400n };
// Market 0 resolves YES with winners; market 1 is never resolved (void after grace);
// market 2 resolves YES but only NO was bet, so nobody registers (void, refunds).
const markets = [
  { coingeckoId: "solana", comparator: 0, strike: 150_000_000_000n, closeTs: T0 + 1000n, deadlineTs: T0 + 2000n, price: 151_250_000_000n },
  { coingeckoId: "jupiter-exchange-solana", comparator: 0, strike: 500_000_000n, closeTs: T0 + 1000n, deadlineTs: T0 + 2000n, price: null },
  { coingeckoId: "bonk", comparator: 1, strike: 20_000n, closeTs: T0 + 1000n, deadlineTs: T0 + 2000n, price: 19_000n },
];

const pool = poolPda().toBytes();
const RELAYER = new Uint8Array(32).fill(11);
const recipient = (u: number) => new Uint8Array(32).fill(20 + u);

interface User {
  keys: Keys;
  counter: number;
  usdc: Note[];
  bets: { note: Note; market: number; side: 0 | 1 }[];
  wins: { note: Note; market: number }[];
}
const users: User[] = [0, 1, 2, 3].map((u) => ({ keys: keysFromSk(1000n + BigInt(u) + BigInt(seed) * 17n), counter: 0, usdc: [], bets: [], wins: [] }));
const nextBlinding = (u: User) => blinding(u.keys, u.counter++);

const tree = new MerkleTree();
const ops: Record<string, unknown>[] = [];
const L = { vault: 0n, usdcNotes: 0n, relayer: 0n, recipients: new Map<string, bigint>(), pool: [0n, 0n, 0n], paid: [0n, 0n, 0n], win: [0n, 0n, 0n], state: ["open", "open", "open"] };
let now = T0;

function push(op: Record<string, unknown>) {
  const owed = L.usdcNotes + L.pool.reduce((a, p, i) => a + (L.state[i] === "void" || L.state[i] === "finalized" ? p - L.paid[i] : p), 0n);
  if (L.vault < owed) throw new Error(`shadow ledger insolvent after ${op.op}`);
  ops.push({ ...op, vault: L.vault.toString(), owed: owed.toString(), markets: L.pool.map((p, i) => ({ pool: p.toString(), paid: L.paid[i].toString(), win: L.win[i].toString() })) });
}

const insert = (keys: Keys, n: Note) => (n.index = tree.insert(noteCommitment(keys, n)));
const proofOp = (p: Proved) => ({ nullifiers: p.nullifiers.map((n) => hex(bigToBytes(n))), relayer: hex(p.extData.relayer) });
const fee = () => pick([0n, 0n, 10_000n, 250_000n]);

// 1. Deposits: two notes each.
for (const [u, user] of users.entries()) {
  for (let k = 0; k < 2; k++) {
    const amount = pick(config.denominations);
    const n: Note = { amount, asset: USDC, blinding: nextBlinding(user) };
    insert(user.keys, n);
    user.usdc.push(n);
    L.vault += amount;
    L.usdcNotes += amount;
    push({ op: "deposit", user: u, amount: amount.toString(), inner: hex(bigToBytes(inner(user.keys.pk, n.blinding))) });
  }
}

// 2. Bets. The first two are fixed (YES and NO on market 0) so the run always has a winner and a loser.
const plan: [number, number, 0 | 1][] = [
  [0, 0, 1],
  [1, 0, 0],
];
for (let i = 0; i < 6; i++) {
  const m = pick([0, 1, 2]);
  plan.push([pick([0, 1, 2, 3]), m, m === 2 ? 0 : (pick([0, 1]) as 0 | 1)]);
}
let label = 0;
for (const [u, market, side] of plan) {
  const user = users[u];
  let stake = pick(config.stakes);
  let f = fee();
  const input = user.usdc.sort((a, b) => Number(b.amount - a.amount))[0];
  if (input && input.amount < stake + f) [stake, f] = [config.stakes[0], 0n];
  if (!input || input.amount < stake + f) continue;
  const p = await proveBet({ tree, inputs: [{ keys: user.keys, note: input }], keys: user.keys, market: BigInt(market), side, stake, fee: f, betBlinding: nextBlinding(user), changeBlinding: nextBlinding(user), pool, relayer: RELAYER, artifacts: art("bet") });
  user.usdc = user.usdc.filter((n) => n !== input);
  insert(user.keys, p.bet);
  insert(user.keys, p.change);
  user.usdc.push(p.change);
  user.bets.push({ note: p.bet, market, side });
  L.usdcNotes -= input.amount;
  L.usdcNotes += p.change.amount;
  L.pool[market] += stake;
  L.vault -= f;
  L.relayer += f;
  push({ op: "bet", label: `bet${label++}`, market, data: hex(betData(p)), ...proofOp(p) });
}

// 3. Resolve markets 0 and 2 after the deadline.
now = T0 + 2000n;
push({ op: "clock", ts: now.toString() });
const outcome = (m: (typeof markets)[number]) => ((m.comparator === 0 ? m.price! >= m.strike : m.price! < m.strike) ? 1 : 0);
for (const m of [0, 2]) {
  L.state[m] = "resolved";
  push({ op: "resolve", market: m, price: markets[m].price!.toString() });
}

// 4. Register every winning bet note (market 0, outcome 1). Market 2 has none.
const win0 = outcome(markets[0]);
let registers = 0;
for (const user of users) {
  for (const b of user.bets.filter((b) => b.market === 0 && b.side === win0)) {
    // The first claim always pays a fee, so the pot-deduction path is exercised.
    const f = registers === 0 ? 10_000n : fee();
    const mintBlinding = nextBlinding(user);
    const p = await proveRegister({ tree, inputs: [{ keys: user.keys, note: b.note }], keys: user.keys, exitAmount: b.note.amount, changeBlinding: nextBlinding(user), pool, relayer: RELAYER, fee: f, market: 0n, mintBlinding, outcome: win0 as 0 | 1, artifacts: art("spend") });
    insert(user.keys, p.change);
    const winNote: Note = { amount: b.note.amount, asset: winAsset(0n), blinding: mintBlinding };
    insert(user.keys, winNote);
    user.wins.push({ note: winNote, market: 0 });
    user.bets = user.bets.filter((x) => x !== b);
    L.win[0] += b.note.amount;
    L.pool[0] -= f;
    L.vault -= f;
    L.relayer += f;
    push({ op: "spend", label: registers++ === 0 ? "register0" : "register", market: 0, data: hex(spendData(p)), ...proofOp(p) });
  }
}

// 5. After the window: finalize 0, void 2 (no winner); after the grace: void 1.
now = T0 + 2000n + config.claimWindow;
push({ op: "clock", ts: now.toString() });
L.state[0] = "finalized";
push({ op: "finalize", market: 0 });
L.state[2] = "void";
push({ op: "void", market: 2 });
now = T0 + 2000n + config.voidGrace;
push({ op: "clock", ts: now.toString() });
L.state[1] = "void";
push({ op: "void", market: 1 });

// 6. Redeem WIN notes, refund bets on void markets.
for (const user of users) {
  for (const w of user.wins) {
    const pay = (w.note.amount * L.pool[0]) / L.win[0];
    const f = fee() > pay ? 0n : fee();
    const mintBlinding = nextBlinding(user);
    const p = await proveRedeem({ tree, inputs: [{ keys: user.keys, note: w.note }], keys: user.keys, exitAmount: w.note.amount, changeBlinding: nextBlinding(user), pool, relayer: RELAYER, fee: f, market: 0n, mintBlinding, artifacts: art("spend") });
    insert(user.keys, p.change);
    const usdc: Note = { amount: pay - f, asset: USDC, blinding: mintBlinding };
    insert(user.keys, usdc);
    user.usdc.push(usdc);
    L.paid[0] += pay;
    L.usdcNotes += pay - f;
    L.vault -= f;
    L.relayer += f;
    push({ op: "spend", label: "redeem", market: 0, data: hex(spendData(p)), ...proofOp(p) });
  }
  for (const b of user.bets.filter((b) => b.market !== 0)) {
    const f = fee();
    const mintBlinding = nextBlinding(user);
    const p = await proveRefund({ tree, inputs: [{ keys: user.keys, note: b.note }], keys: user.keys, exitAmount: b.note.amount, changeBlinding: nextBlinding(user), pool, relayer: RELAYER, fee: f, market: BigInt(b.market), mintBlinding, side: b.side, artifacts: art("spend") });
    insert(user.keys, p.change);
    const usdc: Note = { amount: b.note.amount - f, asset: USDC, blinding: mintBlinding };
    insert(user.keys, usdc);
    user.usdc.push(usdc);
    L.paid[b.market] += b.note.amount;
    L.usdcNotes += b.note.amount - f;
    L.vault -= f;
    L.relayer += f;
    push({ op: "spend", label: "refund", market: b.market, data: hex(spendData(p)), ...proofOp(p) });
  }
}

// A withdraw whose fee exceeds its exit (both under max_fee): the program must
// refuse it. Proved against the current tree but never applied.
{
  const user = users[0];
  const note = user.usdc.find((n) => n.amount > 0n)!;
  const p = await proveWithdraw({ tree, inputs: [{ keys: user.keys, note }], keys: user.keys, exitAmount: 100_000n, changeBlinding: blinding(user.keys, 10_000), pool, relayer: RELAYER, recipient: recipient(0), fee: 200_000n, artifacts: art("spend") });
  push({ op: "spend", label: "fee_above_exit", expect: 10, recipient: hex(recipient(0)), data: hex(spendData(p)), ...proofOp(p) });
}

// 7. Everyone withdraws every USDC note, two at a time, to their own recipient.
for (const [u, user] of users.entries()) {
  const notes = user.usdc.filter((n) => n.amount > 0n);
  for (let i = 0; i < notes.length; i += 2) {
    const inputs = notes.slice(i, i + 2).map((note) => ({ keys: user.keys, note }));
    const total = inputs.reduce((a, x) => a + x.note.amount, 0n);
    const f = i === 0 ? 0n : fee();
    const relayer = f === 0n ? NO_RELAYER.toBytes() : RELAYER;
    const p = await proveWithdraw({ tree, inputs, keys: user.keys, exitAmount: total, changeBlinding: nextBlinding(user), pool, relayer, recipient: recipient(u), fee: f, artifacts: art("spend") });
    insert(user.keys, p.change);
    const r = new PublicKey(recipient(u)).toBase58();
    L.recipients.set(r, (L.recipients.get(r) ?? 0n) + total - f);
    L.usdcNotes -= total;
    L.vault -= total;
    L.relayer += f;
    push({ op: "spend", label: "withdraw", recipient: hex(recipient(u)), data: hex(spendData(p)), ...proofOp(p) });
  }
}

writeFileSync(
  root("programs/shield/tests/fixtures/pool.json"),
  JSON.stringify(
    {
      seed,
      t0: T0.toString(),
      config: Object.fromEntries(Object.entries(config).map(([k, v]) => [k, Array.isArray(v) ? v.map(String) : v.toString()])),
      markets: markets.map((m) => ({ ...m, strike: m.strike.toString(), closeTs: m.closeTs.toString(), deadlineTs: m.deadlineTs.toString(), price: m.price?.toString() ?? null })),
      relayer: hex(RELAYER),
      ops,
      final: { leaves: tree.leaves.length, root: tree.root().toString(16).padStart(64, "0"), vault: L.vault.toString(), relayer: L.relayer.toString(), recipients: Object.fromEntries([...L.recipients].map(([k, v]) => [hex(new PublicKey(k).toBytes()), v.toString()])) },
    },
    null,
    1,
  ) + "\n",
);
console.log(`pool.json: seed ${seed}, ${ops.length} ops, ${tree.leaves.length} leaves, vault dust ${L.vault}`);
await (globalThis as { curve_bn128?: { terminate(): Promise<void> } }).curve_bn128?.terminate();
