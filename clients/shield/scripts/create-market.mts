// Open a token-price market: "Will <coin> be at least / below $<strike> at <deadline>?"
// Bets close at --close; the resolver posts CoinGecko's last price at or before
// --deadline. The admin key signs and pays (~0.0022 SOL rent).
//
//   node clients/shield/scripts/create-market.mts --coin solana --above 150 \
//     --close 2026-12-14T12:00:00Z --deadline 2026-12-14T13:00:00Z [--dry-run]
//   --below <strike> for "below". SHIELD_ADMIN_KEYPAIR (default ~/.config/solana/id.json), SHIELD_RPC (default devnet).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

import { Connection, Keypair, sendAndConfirmTransaction, Transaction } from "@solana/web3.js";

import { CMP, configPda, decodeConfig, marketPda, openMarketIx } from "../src/program.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
/** "0.00002" -> 20000 nano-USD, without floating point. */
export function nanoUsd(s: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,9}))?$/.exec(s);
  if (!m) throw new Error(`strike must be a decimal with at most 9 places, not ${s}`);
  return BigInt(m[1]) * 1_000_000_000n + BigInt((m[2] ?? "").padEnd(9, "0"));
}
const seconds = (s: string | undefined, name: string) => {
  const t = Date.parse(s ?? "");
  if (Number.isNaN(t)) throw new Error(`--${name} must be an ISO time, e.g. 2026-12-14T12:00:00Z`);
  return BigInt(Math.floor(t / 1000));
};

const coin = arg("--coin");
const above = arg("--above");
const below = arg("--below");
if (!coin || (above === undefined) === (below === undefined)) throw new Error("need --coin and exactly one of --above / --below");
const market = { coingeckoId: coin, comparator: above !== undefined ? CMP.atLeast : CMP.below, strike: nanoUsd((above ?? below)!), closeTs: seconds(arg("--close"), "close"), deadlineTs: seconds(arg("--deadline"), "deadline") };
if (market.closeTs > market.deadlineTs) throw new Error("--close must not be after --deadline");

const conn = new Connection(process.env.SHIELD_RPC ?? "https://api.devnet.solana.com", "confirmed");
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync((process.env.SHIELD_ADMIN_KEYPAIR ?? "~/.config/solana/id.json").replace(/^~/, homedir()), "utf8"))));
const config = decodeConfig((await conn.getAccountInfo(configPda()))!.data);
const index = config.marketCount;
console.log(`market ${index}: ${coin} ${above !== undefined ? ">=" : "<"} $${above ?? below}, bets close ${new Date(Number(market.closeTs) * 1000).toISOString()}, resolves at ${new Date(Number(market.deadlineTs) * 1000).toISOString()} by ${config.resolver.toBase58()}`);
console.log(`account ${marketPda(index).toBase58()}`);
if (process.argv.includes("--dry-run")) process.exit(0);
const sig = await sendAndConfirmTransaction(conn, new Transaction().add(openMarketIx(admin.publicKey, index, market)), [admin], { commitment: "confirmed" });
console.log(`opened: ${sig}`);
