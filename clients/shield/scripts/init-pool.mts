// One-time pool setup, run right after the program deploy (the first caller
// becomes admin). Creates Config, Pool and the USDC vault.
//
//   SHIELD_USDC_MINT=<mint> SHIELD_GUARDIAN=<pubkey> SHIELD_RESOLVER=<pubkey> \
//   node clients/shield/scripts/init-pool.mts [--dry-run]
// Defaults: deposits 10 and 100 USDC, stakes 5 and 10 USDC, max relayer fee
// 0.25 USDC, claim window 48 h, void grace 72 h. SHIELD_ADMIN_KEYPAIR, SHIELD_RPC as in create-market.mts.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

import { Connection, Keypair, PublicKey, sendAndConfirmTransaction, Transaction } from "@solana/web3.js";

import { configPda, initPoolIx, poolPda, vaultPda } from "../src/program.ts";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};
const USD = 1_000_000n;
const conn = new Connection(process.env.SHIELD_RPC ?? "https://api.devnet.solana.com", "confirmed");
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync((process.env.SHIELD_ADMIN_KEYPAIR ?? "~/.config/solana/id.json").replace(/^~/, homedir()), "utf8"))));
const args = {
  admin: admin.publicKey,
  usdcMint: new PublicKey(env("SHIELD_USDC_MINT")),
  guardian: new PublicKey(env("SHIELD_GUARDIAN")),
  resolver: new PublicKey(env("SHIELD_RESOLVER")),
  denominations: [10n * USD, 100n * USD],
  stakes: [5n * USD, 10n * USD],
  maxFee: USD / 4n,
  claimWindow: BigInt(process.env.SHIELD_CLAIM_WINDOW_S ?? 48 * 3600),
  voidGrace: BigInt(process.env.SHIELD_VOID_GRACE_S ?? 72 * 3600),
};
if (await conn.getAccountInfo(configPda())) throw new Error(`already initialized: ${configPda().toBase58()}`);
console.log(`config ${configPda().toBase58()}\npool   ${poolPda().toBase58()}\nvault  ${vaultPda().toBase58()}\nadmin  ${admin.publicKey.toBase58()}`);
if (process.argv.includes("--dry-run")) process.exit(0);
console.log(await sendAndConfirmTransaction(conn, new Transaction().add(initPoolIx(args)), [admin], { commitment: "confirmed" }));
