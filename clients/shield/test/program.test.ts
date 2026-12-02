import assert from "node:assert/strict";
import { test } from "node:test";

import { PublicKey } from "@solana/web3.js";

import { decodeMarket, leavesFromLogs, paramsHash, SHIELD_PROGRAM_ID } from "../src/program.ts";

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const leafLine = (index: number, c: number) => {
  const i = Buffer.alloc(8);
  i.writeBigUInt64LE(BigInt(index));
  const commitment = new Uint8Array(32);
  commitment[31] = c;
  return `Program data: ${b64(Buffer.from("leaf"))} ${b64(i)} ${b64(commitment)}`;
};

test("leaf logs count only inside the shield program", () => {
  const id = SHIELD_PROGRAM_ID.toBase58();
  const other = "Evi1111111111111111111111111111111111111111";
  const logs = [
    `Program ${other} invoke [1]`,
    leafLine(0, 99), // a look-alike from another program
    `Program ${other} success`,
    `Program ${id} invoke [1]`,
    leafLine(5, 1),
    `Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [2]`,
    leafLine(9, 98), // printed during a CPI
    `Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success`,
    leafLine(6, 2),
    `Program ${id} consumed 1000 of 200000 compute units`,
    `Program ${id} success`,
  ];
  assert.deepEqual(leavesFromLogs(logs), [
    { index: 5, commitment: 1n },
    { index: 6, commitment: 2n },
  ]);
});

test("market layout and params hash match the program's", async () => {
  // A market account written by tests/pool.rs's layout: index 2, "bonk", strike 20000.
  const d = new Uint8Array(192);
  d[0] = 3;
  d[2] = 1;
  d[3] = 1;
  d[4] = 1;
  Buffer.from(d.buffer).writeBigUInt64LE(2n, 8);
  d.set(Buffer.from("bonk"), 16);
  Buffer.from(d.buffer).writeBigUInt64LE(20_000n, 48);
  Buffer.from(d.buffer).writeBigUInt64LE(7n, 152);
  const m = decodeMarket(d);
  assert.equal(m.index, 2n);
  assert.equal(m.coingeckoId, "bonk");
  assert.equal(m.state, "resolved");
  assert.equal(m.outcome, 1);
  assert.equal(m.strike, 20_000n);
  assert.equal(m.totalPool, 7n);
  // sha256 over id 32 | comparator | strike | close | deadline | resolver (LE integers).
  const h = await paramsHash({ coingeckoId: "bonk", comparator: 1, strike: 20_000n, closeTs: 1n, deadlineTs: 2n, resolver: new PublicKey(new Uint8Array(32).fill(5)) });
  // Expected value from Python hashlib over the same 89 bytes.
  assert.equal(Buffer.from(h).toString("hex"), "48acb5b8179e064d17dcc8c08f327b1750e2cfd9d71d6fadf3d8051265680035");
});
