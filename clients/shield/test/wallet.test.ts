import assert from "node:assert/strict";
import { test } from "node:test";

import { betAsset, blinding, commitment, inner, keysFromSk, USDC, winAsset } from "../src/note.ts";
import { scanWallet } from "../src/wallet.ts";

const USD = 1_000_000n;
const ctx = (state = "open", totalPool = 0n, winningStake = 0n) => ({
  denominations: [10n * USD, 100n * USD],
  stakes: [5n * USD, 10n * USD],
  fees: [0n, 10_000n],
  markets: [{ index: 3n, state, totalPool, winningStake }],
});

test("a wallet's notes come back from the leaf list alone", () => {
  const me = keysFromSk(123n);
  const other = keysFromSk(456n);
  const note = (k: typeof me, c: number, amount: bigint, asset: bigint) => commitment(amount, asset, inner(k.pk, blinding(k, c)));
  // Deposit 100 (c0); bet 5 on side 1 of market 3 with fee 0.01 (bet c1, change 94.99 c2);
  // a zero change (c3) the scan cannot see; a WIN note (c4); a payout of floor(5 x 9.99 / 5) - 0.01 (c5);
  // a refund of 5 - 0.01 (c6).
  const leaves = [
    note(other, 0, 10n * USD, USDC),
    note(me, 0, 100n * USD, USDC),
    note(me, 1, 5n * USD, betAsset(3n, 1n)),
    note(me, 2, 94_990_000n, USDC),
    note(other, 1, 5n * USD, betAsset(3n, 0n)),
    note(me, 3, 0n, betAsset(3n, 1n)),
    note(me, 4, 5n * USD, winAsset(3n)),
    note(me, 5, 9_980_000n, USDC),
    note(me, 6, 4_990_000n, USDC),
  ];
  const { notes, next } = scanWallet(me, leaves, ctx("finalized", 9_990_000n, 5n * USD));
  assert.deepEqual(
    notes.map((n) => [n.counter, n.index, n.kind, n.amount]),
    [
      [0, 1, "usdc", 100n * USD],
      [1, 2, "bet", 5n * USD],
      [2, 3, "usdc", 94_990_000n],
      [4, 6, "win", 5n * USD],
      [5, 7, "usdc", 9_980_000n],
      [6, 8, "usdc", 4_990_000n],
    ],
  );
  assert.equal(notes[1].kind === "bet" && notes[1].side, 1);
  assert.equal(next, 7);
  // Another key finds only its own notes, and nothing of mine.
  assert.deepEqual(scanWallet(other, leaves, ctx()).notes.map((n) => n.index), [0, 4]);
  // Before the market finalizes, the payout amount is not a candidate.
  assert.equal(scanWallet(me, leaves, ctx()).notes.some((n) => n.index === 7), false);
});
