// Submitting proof instructions with someone else paying SOL (the relayer), and
// reading the pool's public state the way an indexer does: the full leaf list
// and the full nullifier list, never per-user queries.
import { Connection, Keypair, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";

import { computeBudgetIx, decodePool, ERR, leavesFromLogs, poolPda, SHIELD_PROGRAM_ID } from "./program.ts";

export interface Relayed {
  signature: string;
  /** Serialized transaction size; the limit is 1,232. */
  bytes: number;
  /** Compute units from the simulation. */
  cu: number | null;
}

export class RelayError extends Error {}

/** The program's reason for a failed transaction, from its error and logs. */
export function explain(err: unknown, logs?: readonly string[] | null): string {
  const custom = /"Custom":(\d+)/.exec(JSON.stringify(err));
  const fromShield = logs?.some((l) => l.startsWith(`Program ${SHIELD_PROGRAM_ID.toBase58()} failed: custom program error`));
  if (custom && fromShield) return ERR[Number(custom[1])] ?? `program error ${custom[1]}`;
  const tokenLog = logs?.find((l) => l.startsWith("Program log: Error:"));
  return tokenLog ? tokenLog.slice("Program log: ".length) : `transaction failed: ${JSON.stringify(err)}`;
}

/** Simulate, then send and confirm `ixs` (after a compute-budget instruction) paid by `payer`. */
export async function relayIx(conn: Connection, payer: Keypair, ixs: TransactionInstruction[]): Promise<Relayed> {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const message = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: [computeBudgetIx(), ...ixs] }).compileToLegacyMessage();
  const tx = new VersionedTransaction(message);
  tx.sign([payer]);
  const raw = tx.serialize();
  const sim = await conn.simulateTransaction(tx, { sigVerify: false, commitment: "confirmed" });
  if (sim.value.err) throw new RelayError(explain(sim.value.err, sim.value.logs));
  const signature = await conn.sendRawTransaction(raw, { skipPreflight: true });
  const conf = await conn.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (conf.value.err) throw new RelayError(explain(conf.value.err));
  return { signature, bytes: raw.length, cu: sim.value.unitsConsumed ?? null };
}

/**
 * Every leaf of the pool, rebuilt from the program's `leaf` logs. Pass the
 * previous result to fetch only newer transactions. Throws if the list has a
 * hole or is behind the on-chain leaf count, so callers never prove against a
 * wrong tree.
 */
export async function syncLeaves(conn: Connection, prev: { leaves: bigint[]; newest?: string } = { leaves: [] }): Promise<{ leaves: bigint[]; newest?: string }> {
  const sigs: { signature: string; err: unknown }[] = [];
  for (let before: string | undefined; ; ) {
    const page = await conn.getSignaturesForAddress(poolPda(), { before, until: prev.newest, limit: 1000 }, "confirmed");
    sigs.push(...page);
    if (page.length < 1000) break;
    before = page[page.length - 1].signature;
  }
  const leaves = prev.leaves.slice();
  const ok = sigs.filter((s) => !s.err).map((s) => s.signature);
  for (let i = 0; i < ok.length; i += 8) {
    const txs = await Promise.all(ok.slice(i, i + 8).map((s) => conn.getTransaction(s, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })));
    for (const tx of txs) {
      // Logs of a failed transaction can still show leaves the runtime rolled back.
      if (!tx || tx.meta?.err) continue;
      for (const l of leavesFromLogs(tx.meta?.logMessages ?? [])) leaves[l.index] = l.commitment;
    }
  }
  const pool = await conn.getAccountInfo(poolPda(), "confirmed");
  if (!pool) throw new Error("shield pool not initialized");
  const count = Number(decodePool(pool.data).nextIndex);
  if (leaves.length < count || leaves.slice(0, count).some((l) => l === undefined)) throw new Error(`indexer behind: ${leaves.filter((l) => l !== undefined).length}/${count} leaves`);
  return { leaves: leaves.slice(0, count), newest: sigs[0]?.signature ?? prev.newest };
}

/** Addresses of every spent-nullifier account (one byte each). */
export async function fetchNullifiers(conn: Connection): Promise<string[]> {
  const accounts = await conn.getProgramAccounts(SHIELD_PROGRAM_ID, { commitment: "confirmed", dataSlice: { offset: 0, length: 0 }, filters: [{ dataSize: 1 }] });
  return accounts.map((a) => a.pubkey.toBase58());
}
