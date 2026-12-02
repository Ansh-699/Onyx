// Recovering a key's notes from public data alone. Notes carry no ciphertext,
// so the wallet rebuilds them: blindings come from sk and a counter, and the
// amounts are the few the app ever creates (fixed deposits and stakes, the
// change of a one-note bet, a refund or payout less the relayer's fee). The
// scan walks counters in order and adds each found note's possible change.
import { betAsset, blinding, commitment, inner, nullifier, USDC, winAsset, type Keys, type Note } from "./note.ts";

export interface ScanMarket {
  index: bigint;
  state: string;
  totalPool: bigint;
  winningStake: bigint;
}

export interface ScanContext {
  denominations: bigint[];
  stakes: bigint[];
  /** Relayer fees the app may have paid (include 0). */
  fees: bigint[];
  markets: ScanMarket[];
}

export type OwnedNote = Note & { index: number; counter: number; commitment: bigint } & (
    | { kind: "usdc" }
    | { kind: "bet"; market: bigint; side: 0 | 1 }
    | { kind: "win"; market: bigint }
  );

type Guess = { amount: bigint; asset: bigint; tag: { kind: "usdc" } | { kind: "bet"; market: bigint; side: 0 | 1 } | { kind: "win"; market: bigint } };

/** Scan counters `from..`, stopping after `gap` counters in a row with no note. */
export function scanWallet(keys: Keys, leaves: bigint[], ctx: ScanContext, gap = 24, from = 0): { notes: OwnedNote[]; next: number } {
  const at = new Map<bigint, number>();
  leaves.forEach((l, i) => at.has(l) || at.set(l, i));
  const usdc = new Set<bigint>(ctx.denominations);
  for (const m of ctx.markets) {
    for (const s of ctx.stakes) {
      for (const f of ctx.fees) {
        if (s > f) usdc.add(s - f); // refund
        if (m.state === "finalized" && m.winningStake > 0n) {
          const pay = (s * m.totalPool) / m.winningStake;
          if (pay > f) usdc.add(pay - f); // redeem
        }
      }
    }
  }
  const fixed: Guess[] = ctx.markets.flatMap((m) =>
    ctx.stakes.flatMap((s) => [
      { amount: s, asset: betAsset(m.index, 0n), tag: { kind: "bet" as const, market: m.index, side: 0 as const } },
      { amount: s, asset: betAsset(m.index, 1n), tag: { kind: "bet" as const, market: m.index, side: 1 as const } },
      { amount: s, asset: winAsset(m.index), tag: { kind: "win" as const, market: m.index } },
    ]),
  );

  const notes: OwnedNote[] = [];
  let misses = 0;
  let c = from;
  for (; misses < gap; c++) {
    const b = blinding(keys, c);
    const inn = inner(keys.pk, b);
    const guesses: Guess[] = [...[...usdc].map((amount) => ({ amount, asset: USDC, tag: { kind: "usdc" as const } })), ...fixed];
    const hit = guesses.find((g) => at.has(commitment(g.amount, g.asset, inn)));
    if (!hit) {
      misses++;
      continue;
    }
    misses = 0;
    const cm = commitment(hit.amount, hit.asset, inn);
    notes.push({ amount: hit.amount, asset: hit.asset, blinding: b, index: at.get(cm)!, counter: c, commitment: cm, ...hit.tag } as OwnedNote);
    if (hit.tag.kind === "usdc") for (const s of ctx.stakes) for (const f of ctx.fees) if (hit.amount > s + f) usdc.add(hit.amount - s - f);
  }
  return { notes, next: c - misses };
}

/** The nullifier of an owned note (its leaf index is known). */
export const ownedNullifier = (keys: Keys, n: OwnedNote) => nullifier(keys.sk, n.commitment, n.index);
