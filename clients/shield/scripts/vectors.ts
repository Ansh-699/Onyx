// Prints the Poseidon parity vectors (clients/shield/test/fixtures/poseidon.json).
// The JS tests and the Rust light-poseidon / syscall tests both assert against them.
import { poseidon1, poseidon2, poseidon3 } from "poseidon-lite";
import { P, USDC, betAsset, commitment, inner, keysFromSk, nullifier, winAsset } from "../src/note.ts";

const hex = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");
const k = keysFromSk(12345n);
const inn = inner(k.pk, 777n);
const cm = commitment(1_000_000n, USDC, inn);
const rows: [string, bigint[], bigint][] = [
  ["poseidon1", [1n], poseidon1([1n])],
  ["poseidon2", [1n, 2n], poseidon2([1n, 2n])],
  ["poseidon3", [1n, 2n, 3n], poseidon3([1n, 2n, 3n])],
  ["poseidon2 at p-1", [P - 1n, 0n], poseidon2([P - 1n, 0n])],
  ["pubkey(12345)", [12345n], k.pk],
  ["inner(pk, 777)", [k.pk, 777n], inn],
  ["commitment(1e6, USDC, inner)", [1_000_000n, USDC, inn], cm],
  ["nullifier(12345, cm, 5)", [12345n, cm, 5n], nullifier(12345n, cm, 5)],
  ["betAsset(7, 1)", [2n, 7n, 1n], betAsset(7n, 1n)],
  ["winAsset(7)", [3n, 7n], winAsset(7n)],
];
console.log(JSON.stringify(rows.map(([name, inputs, output]) => ({ name, inputs: inputs.map(hex), output: hex(output) })), null, 2));
