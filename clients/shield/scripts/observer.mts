// What an outside observer learns from public chain data alone. Reads every
// shield-program transaction over RPC, lists what each one shows, tries to
// link deposits to bets, claims and withdrawals by amount and timing, and
// reports the anonymity set of each step.
//
//   SHIELD_RPC=http://127.0.0.1:8899 node clients/shield/scripts/observer.mts
// With /tmp/onyx-shield-e2e.json present (from e2e.mts) it also scores its guesses.
import { existsSync, readFileSync } from "node:fs";

import { Connection } from "@solana/web3.js";
import { Buffer } from "buffer";

import { IX, SHIELD_PROGRAM_ID } from "../src/program.ts";

const conn = new Connection(process.env.SHIELD_RPC ?? "http://127.0.0.1:8899", "confirmed");
const NAME: Record<number, string> = Object.fromEntries(Object.entries(IX).map(([k, v]) => [v, k]));
const u64 = (d: Buffer, o: number) => d.readBigUInt64LE(o);

type Event = { t: number; kind: string; who?: string; amount?: bigint; fee?: bigint; to?: string; market?: string };
const sigs = [];
for (let before: string | undefined; ; ) {
  const page = await conn.getSignaturesForAddress(SHIELD_PROGRAM_ID, { before, limit: 1000 });
  sigs.push(...page);
  if (page.length < 1000) break;
  before = page[page.length - 1].signature;
}
const events: Event[] = [];
for (const s of sigs.reverse()) {
  if (s.err) continue;
  const tx = await conn.getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  if (!tx) continue;
  const keys = tx.transaction.message.staticAccountKeys;
  for (const ix of tx.transaction.message.compiledInstructions) {
    if (!keys[ix.programIdIndex].equals(SHIELD_PROGRAM_ID)) continue;
    const d = Buffer.from(ix.data);
    const acc = (i: number) => keys[ix.accountKeyIndexes[i]].toBase58();
    const t = tx.blockTime ?? 0;
    const kind = NAME[d[0]] ?? `tag ${d[0]}`;
    if (d[0] === IX.deposit) events.push({ t, kind, who: acc(0), amount: u64(d, 1) });
    else if (d[0] === IX.bet) events.push({ t, kind, who: acc(0), market: acc(9), amount: u64(d, 1 + 256 + 160), fee: u64(d, 1 + 256 + 168) });
    else if ([IX.withdraw, IX.register, IX.redeem, IX.refund].includes(d[0] as 12))
      events.push({ t, kind, who: acc(0), amount: u64(d, 1 + 256 + 128), fee: u64(d, 1 + 256 + 136), ...(d[0] === IX.withdraw ? { to: acc(9) } : { market: acc(9) }) });
    else events.push({ t, kind });
  }
}

const usd = (v?: bigint) => (v === undefined ? "" : `${(Number(v) / 1e6).toFixed(2)} USDC`);
console.log("Public record (time, step, signer or relayer, amount):");
for (const e of events) console.log(`  ${e.t}  ${e.kind.padEnd(10)} ${(e.who ?? "").slice(0, 8).padEnd(9)} ${usd(e.amount).padEnd(13)} ${e.fee ? `fee ${usd(e.fee)}` : ""} ${e.to ? `to ${e.to.slice(0, 8)}` : ""}`);

const deposits = events.filter((e) => e.kind === "deposit");
const depositors = (before: number) => new Set(deposits.filter((d) => d.t <= before).map((d) => d.who));
console.log("\nWhat links, and the anonymity set of each step:");
for (const e of events.filter((e) => ["bet", "register", "redeem", "refund", "withdraw"].includes(e.kind))) {
  const signers = new Set(events.filter((x) => x.kind !== "deposit" && x.kind === e.kind).map((x) => x.who));
  const candidates = depositors(e.t);
  // A bet or withdrawal can only be funded by deposits at least this large (one-note spends).
  const need = e.kind === "bet" ? e.amount! + e.fee! : 0n;
  const byAmount = new Set(deposits.filter((d) => d.t <= e.t && d.amount! >= need).map((d) => d.who));
  const sameSize = e.kind === "register" ? events.filter((b) => b.kind === "bet" && b.market === e.market && b.amount === e.amount).length : undefined;
  console.log(
    `  ${e.kind.padEnd(9)} ${usd(e.amount).padEnd(13)} sent by ${signers.size === 1 ? "the relayer (same key for every user)" : `${signers.size} keys`}; ` +
      `could be any of ${byAmount.size} of ${candidates.size} depositors` +
      (sameSize !== undefined ? `; matches ${sameSize} bets of that size on that market (side never shown)` : ""),
  );
}

// Amounts that no single deposit explains carry winnings: they tie a withdrawal to a redeem.
const maxDeposit = deposits.reduce((a, d) => (d.amount! > a ? d.amount! : a), 0n);
for (const w of events.filter((e) => e.kind === "withdraw" && e.amount! > maxDeposit)) {
  console.log(`  amount leak: withdrawal of ${usd(w.amount)} to ${w.to!.slice(0, 8)} exceeds every deposit, so it includes a payout (a winner withdrew here).`);
}

// Naive linker: each withdrawal belongs to the earliest unclaimed depositor (FIFO by time).
const fifo = [...deposits];
const guesses = events.filter((e) => e.kind === "withdraw").map((w) => ({ to: w.to!, guess: fifo.shift()?.who }));
console.log("\nFIFO timing guess (withdrawal -> depositor):");
for (const g of guesses) console.log(`  ${g.to.slice(0, 8)} <- ${g.guess?.slice(0, 8)}`);

const truthFile = "/tmp/onyx-shield-e2e.json";
if (existsSync(truthFile)) {
  const truth = JSON.parse(readFileSync(truthFile, "utf8")).truth as { depositor: string; withdrawTo: string }[] | undefined;
  if (truth) {
    const right = guesses.filter((g) => truth.some((t) => t.withdrawTo === g.to && t.depositor === g.guess)).length;
    console.log(`  scored against e2e ground truth: ${right}/${guesses.length} right; a coin flip expects ${(guesses.length / Math.max(1, new Set(deposits.map((d) => d.who)).size)).toFixed(1)}`);
  }
}
const set = new Set(deposits.map((d) => d.who)).size;
console.log(`\nAnonymity set: ${set} depositing wallet${set === 1 ? "" : "s"}. Every bet, claim and withdrawal above hides among them, and no more.`);
console.log("Hidden from this record: which deposit funded which bet, every bet's side, which bet a claim spent, and losing bets entirely.");
