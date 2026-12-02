# Onyx shielded pool circuits

Two Groth16 circuits (circom 2.2, BN254) for the private betting pool:

| Circuit | Use | Constraints | Public inputs |
|---|---|---|---|
| `src/bet.circom` | 2 USDC notes in, a bet note and a USDC change note out | 12,726 | 9 |
| `src/spend.circom` | 2 notes of one asset in, one change note out, plus an exit amount the program pays or mints | 12,412 | 8 |

`spend` serves withdraw, register, redeem and refund. `src/lib.circom` holds the shared templates.

## License

The circuits include [circomlib](https://github.com/iden3/circomlib) templates (Poseidon, Num2Bits, IsEqual), and the build uses [snarkjs](https://github.com/iden3/snarkjs). Both are **GPL-3.0**. The compiled `bet.wasm` / `spend.wasm` and the proving keys in `app/public/zk/` are built from circomlib code, so treat them as GPL-3.0 derived works when you redistribute them.

## Definitions

All hashes are circomlib Poseidon over BN254, the same function as the Solana `sol_poseidon` syscall with `Bn254X5` and as light-poseidon `new_circom(n)`.

```
pubkey     = Poseidon(sk)
inner      = Poseidon(pubkey, blinding)
commitment = Poseidon(amount, asset, inner)
nullifier  = Poseidon(sk, commitment, leafIndex)

USDC       = 1
bet asset  = Poseidon(2, market, side)     side in {0, 1}
WIN asset  = Poseidon(3, market)
```

`market` is the market's u64 index. Every amount, stake, fee and exit is range-checked to 64 bits. The tree is depth 20, `Poseidon(left, right)`, empty leaf 0. An input of amount 0 is a dummy: its Merkle root is not checked, so a proof can spend one real note.

## Public inputs, in order

Each is a 32-byte big-endian field element, in exactly this order (snarkjs `publicSignals` order):

**bet** (9): `root, nullifier[0], nullifier[1], outCommitment[0] (bet note), outCommitment[1] (USDC change), market, stake, fee, extDataHash`

Constraint: `in[0] + in[1] = stake + change + fee`. The bet note has `amount = stake` and the private side's asset.

**spend** (8): `root, nullifier[0], nullifier[1], outCommitment (change), assetMode, assetParam, exitAmount, extDataHash`

- `assetMode = 0`: asset = `assetParam`.
- `assetMode = 1`: asset = `Poseidon(2, assetParam, s)` for a private `s` in {0, 1}.

Constraint: `in[0] + in[1] = change + exitAmount`, and the change note keeps the input asset.

| Action | assetMode | assetParam | What the program does with exitAmount |
|---|---|---|---|
| withdraw | 0 | 1 (USDC) | pays `exitAmount - fee` to `recipient`, `fee` to `relayer` |
| register | 0 | `Poseidon(2, market, outcome)` | adds it to the winning total, mints a WIN note of `exitAmount` |
| redeem | 0 | `Poseidon(3, market)` | mints a USDC note of `floor(exitAmount x rate)` |
| refund | 1 | `market` | mints a USDC note of `exitAmount` (side stays hidden) |

## extDataHash

145 bytes, then sha256, then the top three bits of the first byte cleared:

```
action u8 | pool 32 | market u64 BE | recipient 32 | relayer 32 | fee u64 BE | mintInner 32 BE
action: 0 bet, 1 withdraw, 2 register, 3 redeem, 4 refund
```

`recipient` is the USDC token account a withdraw pays (zeros otherwise), `relayer` the relayer's USDC token account (zeros for none), `mintInner` the `inner` of the note the program mints (0 when none). `pool` is the pool account address.

The result is below 2^253 < p, so it is always a field element and the verifier's range check never rejects it. That is a reduction by truncation rather than `mod p`: it costs three bits of the 256 (collision resistance stays near 2^126) and saves big-integer arithmetic on chain. The SDK (`extDataHash`) and the program (`ext_data_hash`) both implement it.

## Changes from the first design, and why

- **The leaf index is bound to the Merkle path.** The path bits come from `Num2Bits(20)` of the private `leafIndex`, which the nullifier also hashes. Otherwise a prover could choose any index for one note and get a new nullifier each time, which is unlimited double spending.
- **The two nullifiers of one proof must differ.** Without this, one note could be spent twice in a single proof.
- **side, s and assetMode are constrained to {0, 1}.** Otherwise `Poseidon(2, market, 2)` would be a third "side" that never wins or loses, and `assetMode = 2` would let a proof pick an asset the program never meant.
- **extData carries an action tag and the pool address.** One proof cannot be replayed as another action that happens to share public inputs, or against another deployment.
- **extDataHash enters a constraint** (it is squared), so the proof commits to it like Tornado Nova does.
- **The minted note's `inner` is inside extDataHash.** A relayer cannot swap in its own `inner` and take the WIN or payout note.

## What the program must check (the circuits cannot)

- The root is one of the pool's recent roots; each nullifier is new (a program-owned account per nullifier); both nullifier accounts are created even for dummy inputs.
- It recomputes `extDataHash` from the accounts and arguments it actually uses, never from a client-supplied hash.
- Per action, `assetMode` and `assetParam` are exactly the row in the table above. A withdraw with any `assetParam` but 1 would pay USDC for a bet or WIN note.
- register only after resolution and inside the window; redeem only after finalize; refund only for a void market or one with no registered winner; bets only while the market is open, and only in the fixed stake sizes.
- `fee <= exitAmount` for withdraw, and the u128 floor maths for the payout rate.
- Public inputs are canonical (below p). groth16-solana's `verify()` checks this; `verify_unchecked()` would let `nullifier + p` pass as a second, different-looking nullifier.

## Privacy limits

- Deposits and withdrawals show wallet and amount; bets show market and stake; register shows that a winning stake of that size exists. Fixed sizes keep amounts from linking steps.
- A WIN note's commitment is public at register time (its `inner` is in extData), and redeem spends a WIN note of the same stake. Fixed sizes are what hide which register a redeem follows.
- With few users the hiding set is small. The relayer sees IP and timing.

## Dev trusted setup (devnet only)

`build.sh`:

1. Downloads `powersOfTau28_hez_final_14.ptau` (Hermez, 2^14 constraints) from the URL in the snarkjs README and checks its blake2b-512 hash from the same README.
2. Runs `snarkjs groth16 setup` (deterministic), then one phase-2 contribution with `snarkjs zkey beacon`, beacon `sha256("onyx-shield dev setup v1")`, 2^10 iterations.
3. Exports the verifying keys as JSON and as Rust constants for groth16-solana (`programs/shield/src/vk.rs`, via `export-vk.mjs`), and copies `bet.wasm`, `bet.zkey`, `spend.wasm`, `spend.zkey` to `app/public/zk/`.

**The beacon is public, so anyone can recompute the phase-2 secret and forge proofs.** That is acceptable for devnet only. Mainnet needs a multi-party phase-2 ceremony and new keys. Two runs produce byte-identical outputs; `build.sh` prints the sha256 of each.

Committed artifacts: `bet.wasm` 2,511,170 B, `bet.zkey` 7,446,992 B, `spend.wasm` 2,509,735 B, `spend.zkey` 7,278,344 B, two vkey JSON files of about 4 KB: 19.75 MB in total.

## Build

```sh
bun install --filter @onyx/circuits    # snarkjs and circomlib
bash circuits/build.sh                  # needs circom 2.2 on PATH, about 1 minute
```
