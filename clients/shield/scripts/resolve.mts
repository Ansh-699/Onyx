// Resolver and crank for token-price markets.
//
// For every open market past its deadline, posts the last CoinGecko price at
// or before the deadline (/coins/{id}/market_chart/range), signed by the
// resolver key, with the market's parameter hash recomputed from its terms.
// With --crank it also finalizes markets whose claim window ended and voids
// markets that nobody can resolve or nobody won (both permissionless).
//
//   SHIELD_RESOLVER_KEYPAIR=~/.config/solana/onyx-resolver.json \
//   COINGECKO_API_KEY=... node clients/shield/scripts/resolve.mts [--market N] [--crank] [--dry-run]
// SHIELD_RPC defaults to devnet. COINGECKO_PLAN=pro for a paid key; no key uses the public API.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

import { Connection, Keypair, sendAndConfirmTransaction, Transaction } from "@solana/web3.js";

import { planFromEnv, priceAt } from "../src/coingecko.ts";
import { decodeMarket, finalizeIx, marketPda, paramsHash, resolveIx, SHIELD_PROGRAM_ID, voidIx, type MarketState } from "../src/program.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const flag = (name: string) => process.argv.includes(name);
const keypair = (path: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path.replace(/^~/, homedir()), "utf8"))));

const conn = new Connection(process.env.SHIELD_RPC ?? "https://api.devnet.solana.com", "confirmed");
const dry = flag("--dry-run");
const plan = planFromEnv(process.env);
const signer = dry ? undefined : keypair(process.env.SHIELD_RESOLVER_KEYPAIR ?? "~/.config/solana/id.json");
const now = Math.floor(Date.now() / 1000);

const only = arg("--market");
const markets: MarketState[] = only
  ? [decodeMarket((await conn.getAccountInfo(marketPda(BigInt(only))))!.data)]
  : (await conn.getProgramAccounts(SHIELD_PROGRAM_ID, { filters: [{ dataSize: 192 }] })).map((a) => decodeMarket(a.account.data)).sort((a, b) => Number(a.index - b.index));

const send = async (label: string, tx: Transaction) => {
  if (dry || !signer) return console.log(`  dry run: would send ${label}`);
  console.log(`  ${label}: ${await sendAndConfirmTransaction(conn, tx, [signer], { commitment: "confirmed" })}`);
};

for (const m of markets) {
  const terms = `${m.coingeckoId} ${m.comparator === 0 ? ">=" : "<"} $${Number(m.strike) / 1e9}`;
  console.log(`market ${m.index} (${terms}): ${m.state}, deadline ${new Date(Number(m.deadlineTs) * 1000).toISOString()}`);
  if (m.state === "open" && now >= Number(m.deadlineTs)) {
    if (signer && !signer.publicKey.equals(m.resolver)) {
      console.log(`  skipped: resolver is ${m.resolver.toBase58()}, this key is ${signer.publicKey.toBase58()}`);
      continue;
    }
    const hash = await paramsHash(m);
    if (Buffer.compare(Buffer.from(hash), Buffer.from(m.paramsHash)) !== 0) throw new Error(`market ${m.index}: parameter hash does not match its terms`);
    const p = await priceAt(plan, m.coingeckoId, Number(m.deadlineTs));
    console.log(`  CoinGecko (${plan.plan}): $${p.price} at ${new Date(p.ts * 1000).toISOString()}, ${Number(m.deadlineTs) - p.ts} s before the deadline`);
    await send(`resolve at ${p.nanoUsd} nano-USD`, new Transaction().add(resolveIx(signer?.publicKey ?? m.resolver, m.index, p.nanoUsd, hash)));
  } else if (flag("--crank") && m.state === "resolved" && now >= Number(m.claimEnd)) {
    await send(m.winningStake > 0n ? "finalize" : "void (no winner registered)", new Transaction().add(m.winningStake > 0n ? finalizeIx(m.index) : voidIx(m.index)));
  } else if (flag("--crank") && m.state === "open" && now >= Number(m.deadlineTs + m.voidGrace)) {
    await send("void (never resolved)", new Transaction().add(voidIx(m.index)));
  }
}
