// Can bet sides be recovered from the public leaves without the owner's key?
// v1's sealed orders fell to ~2 million hashes (a public nonce below 1e9). Here
// a note is Poseidon(amount, asset, Poseidon(pk, Poseidon(sk, counter))), so
// the attacker enumerates every market x side x stake x counter, with the
// guesses an attacker could make for sk: small integers, and hashes of every
// public key that ever touched the pool. Nothing should match. With the real
// sk (a throwaway key e2e.mts writes, as a positive control) the same loop
// finds that user's bets, which shows the enumeration itself is sound.
//
//   SHIELD_RPC=http://127.0.0.1:8899 node clients/shield/scripts/bruteforce.mts
import { existsSync, readFileSync } from "node:fs";

import { Connection } from "@solana/web3.js";

import { betAsset, blinding, bytesToBig, commitment, inner, keysFromSk, P, type Keys } from "../src/note.ts";
import { configPda, decodeConfig, SHIELD_PROGRAM_ID } from "../src/program.ts";
import { syncLeaves } from "../src/relay.ts";

const conn = new Connection(process.env.SHIELD_RPC ?? "http://127.0.0.1:8899", "confirmed");
const COUNTERS = Number(process.env.COUNTERS ?? 64);

const { leaves } = await syncLeaves(conn);
const leafSet = new Set(leaves);
const config = decodeConfig((await conn.getAccountInfo(configPda()))!.data);
const markets = Array.from({ length: Number(config.marketCount) }, (_, i) => BigInt(i));

// Every public key that appears in a shield transaction.
const pubkeys = new Set<string>();
for (const s of await conn.getSignaturesForAddress(SHIELD_PROGRAM_ID, { limit: 1000 })) {
  const tx = await conn.getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  tx?.transaction.message.staticAccountKeys.forEach((k) => pubkeys.add(k.toBase58()));
}

function attack(keys: Keys[]): { tried: number; found: { market: bigint; side: number; stake: bigint; counter: number }[] } {
  let tried = 0;
  const found = [];
  const assets = markets.flatMap((m) => [0n, 1n].map((side) => ({ m, side, asset: betAsset(m, side) })));
  for (const k of keys) {
    for (let c = 0; c < COUNTERS; c++) {
      const inn = inner(k.pk, blinding(k, c));
      for (const { m, side, asset } of assets) {
        for (const stake of config.stakes) {
          tried++;
          if (leafSet.has(commitment(stake, asset, inn))) found.push({ market: m, side: Number(side), stake, counter: c });
        }
      }
    }
  }
  return { tried, found };
}

const t = performance.now();
const guesses: Keys[] = [
  ...Array.from({ length: 256 }, (_, i) => keysFromSk(BigInt(i))),
  ...[...pubkeys].map((k) => keysFromSk(bytesToBig(new TextEncoder().encode(k).slice(0, 31)) % P)),
];
const blind = attack(guesses);
console.log(`Without sk: ${blind.tried.toLocaleString()} commitments tried (${guesses.length} key guesses x ${COUNTERS} counters x ${markets.length} markets x 2 sides x ${config.stakes.length} stakes) against ${leaves.length} leaves in ${Math.round(performance.now() - t)} ms: ${blind.found.length} found.`);

const truth = "/tmp/onyx-shield-e2e.json";
if (existsSync(truth)) {
  const sk = JSON.parse(readFileSync(truth, "utf8")).controlSk as string | undefined;
  if (sk) {
    const control = attack([keysFromSk(BigInt(sk))]);
    console.log(`With the control user's real sk: ${control.found.length} bet note(s) found: ${control.found.map((f) => `market ${f.market} side ${f.side} stake ${Number(f.stake) / 1e6}`).join(", ")}.`);
  }
}
process.exit(blind.found.length === 0 ? 0 : 1);
