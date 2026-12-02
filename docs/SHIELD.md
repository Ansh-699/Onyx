# Onyx v2: the shielded betting pool

A private pari-mutuel pool for token-price markets ("Will SOL be at or above
$150 at 13:00 UTC?"). Users deposit fixed amounts of USDC into one shared pool,
then bet, claim and withdraw with Groth16 proofs, so the chain never shows
which deposit placed which bet or which side it took. CoinGecko supplies the
resolution price.

| Piece | Where |
|---|---|
| Circuits (`bet`, `spend`) | `circuits/` (see its README for signals and constraints) |
| Program (Pinocchio, `no_std`) | `programs/shield` |
| SDK (keys, tree, proving, instructions, indexer, wallet scan, CoinGecko) | `clients/shield` |
| Relayer and state API | `app/src/app/api/shield/{relay,state}` |
| Web page | `app/src/app/shield` (`/shield`, "Private" in the nav) |
| Scripts | `clients/shield/scripts/` |

Program id `9BtnRvCtCWWQMmAwNSdS8sArDwDsqm828sVMnry7QKv8`. Its keypair lives at
`~/.config/solana/onyx-shield-program.json` and never enters the repository.
**It is not deployed yet**; see "Deploy" below.

## How a bet stays private

1. **Key.** The page asks the wallet to sign a fixed message. `sk = sha256(signature) mod p`.
   Ed25519 signatures are deterministic, so the same wallet always gets the same key, on
   any device. The key stays in the tab's memory.
2. **Deposit (public).** The wallet sends 10 or 100 USDC to the vault with a commitment
   `Poseidon(amount, USDC, Poseidon(pk, blinding))`. The program computes the commitment
   itself from the amount it received, so a deposit cannot claim more than it paid.
3. **Bet (private).** The browser proves, in a web worker, that it owns an unspent note in
   the tree and splits it into a bet note (asset `Poseidon(2, market, side)`), a change note
   and a relayer fee. The relayer sends the transaction and pays the SOL. The chain sees a
   nullifier, two new commitments, the market, the stake and the fee. The side is inside
   the bet note's asset hash.
4. **Resolve.** After the deadline the resolver posts CoinGecko's last price at or before
   it, with a hash of the market's terms; the program checks the hash and the comparator.
5. **Register (private, automatic).** During the claim window a winner spends its bet note
   with the outcome as the public asset; the program adds the stake to `winning_stake` and
   mints a WIN note. A losing note cannot pass this proof.
6. **Finalize, redeem.** After the window anyone finalizes. Each WIN note redeems for
   `floor(stake x total_pool / winning_stake)` (u128 math) as a fresh USDC note.
7. **Refund.** A market that is never resolved (deadline + grace) or that nobody won is
   voided; every bet note refunds its stake, and the refund proof hides the side.
8. **Withdraw.** Any USDC note pays out to any wallet. The relayer creates that wallet's
   token account in the same transaction.

Notes carry no ciphertext. A wallet's notes come back by scanning: blindings are
`Poseidon(sk, counter)`, and the few amounts the app creates (fixed deposits and stakes, a
one-note bet's change, refunds and payouts less the fee) are tried per counter. The page
fetches the **full** leaf and nullifier lists, the same answer for every visitor, so the
server never learns which notes a visitor holds.

## What is hidden, what is not, what is trusted

| Hidden | Public | Trusted |
|---|---|---|
| Which deposit paid for which bet | That a wallet deposited, and the fixed amount | The resolver key posts the CoinGecko price honestly (the program checks only timing, terms and the comparator) |
| Every bet's side and owner | Each market's total pool, stake sizes, bet count and times | CoinGecko's price at the deadline |
| Who registered a win and which bet it was | `winning_stake` after the window, and the resolved price | The relayer to send (it can refuse, never steal: the fee and the destination are bound by the proof) |
| Losing bets (never touched again) | Every withdrawal's amount and destination | The trusted setup: the committed proving keys come from a single-contributor dev ceremony; mainnet needs a real one |
| Where winnings went | Timing of every action | The admin (opens markets) and guardian (can pause; only the admin unpauses) |

Known leaks, measured by `observer.mts`: amounts that no single deposit explains reveal a
payout, and with a tiny anonymity set timing alone links deposits to withdrawals. In the
two-user e2e run a naive first-in-first-out guess linked **2 of 2** withdrawals to their
depositors. Privacy grows only with the number of depositors and with time between steps.

## Accounts

| Account | Seeds | Size | Holds |
|---|---|---|---|
| Config | `"config"` | 264 | admin, guardian, resolver, USDC mint, vault, denominations[4], stakes[4], max fee, claim window, void grace, market count, paused |
| Pool | `"pool"` | 2,712 | next leaf index, depth-20 frontier, 64-root ring buffer |
| Vault | `"vault"` | 165 | SPL token account owned by Config |
| Market | `"market"`, index u64 LE | 192 | CoinGecko id, comparator, strike (USD x 1e9), close, deadline, resolver, terms hash, window, grace, state, outcome, total pool, winning stake, paid out, price, claim end |
| Nullifier | `"nullifier"`, nullifier 32 BE | 1 | existence = spent; created with transfer + assign + allocate, so pre-funding the address blocks nothing |

## Instructions

| Tag | Instruction | Signer | Notes |
|---|---|---|---|
| 10 | init_pool | first caller becomes admin | run right after deploy |
| 11 | deposit | user wallet | fixed denominations only |
| 12 | withdraw | relayer | spend proof, recipient bound |
| 13 | open_market | admin | `now < close <= deadline` |
| 14 | bet | relayer | bet proof, before close |
| 15 | resolve | market's resolver | after the deadline, terms hash must match |
| 16 | void | anyone | never resolved after grace, or no winner after the window |
| 17 | register | relayer | resolved, inside the claim window; fee comes out of the pot |
| 18 | finalize | anyone | after the window, with at least one winner |
| 19 | redeem | relayer | finalized market, WIN note to USDC note |
| 20 | refund | relayer | void market, side stays private |
| 21 | set_pause | admin, or guardian (pause only) | pause stops deposit, bet and every spend; resolve, void and finalize still run |

Every proof instruction carries 432 bytes after the tag: the 256-byte proof, then the root,
two nullifiers, the output commitments and the public amounts. The program rebuilds every
public input itself, including the `extDataHash` over action, pool, market, recipient,
relayer token account, fee and the inner of any minted note, and verifies with
`groth16-solana` (`verify`, never `verify_unchecked`). Roots older than 64 updates are
refused. New leaves are logged as `sol_log_data(["leaf", index u64 LE, commitment])`; the
indexer only trusts lines logged inside the shield program's own invocation and skips
failed transactions.

## Measured

Local `solana-test-validator`, real proofs, Node 24 on this laptop (`e2e.mts`, second run):

| Step | Prove (ms) | CU | Transaction bytes (limit 1,232) |
|---|---|---|---|
| deposit | none | 20,067 / 20,056 | 376 |
| bet | 1,075 / 736 | 162,055 / 159,061 | 941 |
| register | 654 | 159,385 | 941 |
| redeem | 757 | 153,826 | 941 |
| withdraw (with recipient account creation) | 719 / 722 | 151,819 / 156,314 | 1,047 |

The first run's first bet took 2,346 ms (cold start). LiteSVM (`programs/shield/tests/pool.rs`)
reports bet 159,078, register 158,266, redeem 159,916, refund 161,899, withdraw 141,719,
deposit 20,217, resolve 403, finalize 331 and void 339 CU. The SBF program is 59 KB.
Browser proving time is unmeasured.

Payout check from the e2e: two 10 USDC deposits, 5 USDC on each side, fee 0.01 per
relayed step. The winner withdrew 14.96 USDC and the loser 4.98 USDC, the vault ended at 0
and the relayer earned 0.06 USDC, all equal to the expected values.

`bruteforce.mts`: 74,240 candidate commitments without the key (290 key guesses x 64
counters x markets x sides x stakes) found 0 bet notes; the same loop with one user's real
key found that user's bet, so the search itself is sound.

## Tests

```
cd clients/shield && node --test test/*.test.ts                 # SDK: notes, tree, proofs, program layouts, wallet scan
node clients/shield/scripts/pool-fixtures.ts 2                    # regenerate the 40-step LiteSVM fixture (real proofs)
cd programs/shield && cargo build-sbf --arch v0 --sbf-out-dir ../../target/deploy && cargo test
node clients/shield/scripts/e2e.mts [--keep]                      # full lifecycle on a local validator
SHIELD_RPC=http://127.0.0.1:8899 node clients/shield/scripts/observer.mts
SHIELD_RPC=http://127.0.0.1:8899 node clients/shield/scripts/bruteforce.mts
```

The LiteSVM suite replays a seeded four-user run (deposits, bets on three markets, a
resolved market, a never-resolved market voided after grace, a resolved market nobody won)
against a JavaScript shadow ledger and checks after every step that the vault covers every
unspent note, totals match, and `paid_out <= total_pool`. It also covers double spends,
roots expiring after 64 updates, proofs replayed against another market, fee, relayer or
action, early resolve, late bets, registering outside the window, floor rounding, nullifier
pre-funding, a nullifier that is not its PDA, pause, and admin-only market creation.
63 hand-written mutations of the money paths: 61 fail a test. The two that survive are
equivalent (a market cannot leave Open before its close; an all-dummy proof cannot carry a
positive amount).

## Deploy (user-run)

Nothing here has been deployed. In order, on devnet:

```
# 1. Build and deploy. Program-data rent for the 60,504-byte .so read 0.156 SOL on devnet and
#    0.308 SOL on mainnet (`solana rent 60549`, Dec 3 2026); a deploy briefly needs a buffer of the same size.
cd programs/shield && cargo build-sbf --arch v0 --sbf-out-dir ../../target/deploy
solana program deploy ../../target/deploy/onyx_shield.so \
  --program-id ~/.config/solana/onyx-shield-program.json --url devnet

# 2. Immediately: the first init_pool caller becomes admin.
SHIELD_USDC_MINT=<test USDC mint> SHIELD_GUARDIAN=<pubkey> SHIELD_RESOLVER=<pubkey> \
  node clients/shield/scripts/init-pool.mts

# 3. Open markets.
node clients/shield/scripts/create-market.mts --coin solana --above 150 \
  --close 2026-12-14T12:00:00Z --deadline 2026-12-14T13:00:00Z

# 4. Run the resolver and crank on a schedule (cron, every few minutes).
SHIELD_RESOLVER_KEYPAIR=~/.config/solana/onyx-resolver.json COINGECKO_API_KEY=<demo key> \
  node clients/shield/scripts/resolve.mts --crank

# 5. App env (server): SHIELD_RPC, ANCHOR_WALLET (the relayer key: holds SOL, earns the
#    USDC fees), optional SHIELD_RELAY_FEE / SHIELD_RELAY_WITHDRAW_FEE (base units,
#    defaults 10000 and 200000), COINGECKO_API_KEY, COINGECKO_PLAN.
```

Mainnet additionally needs a multi-party trusted setup for both circuits, a fresh
program keypair, the guardian on a separate machine, and an audit.

## CoinGecko

`clients/shield/src/coingecko.ts` handles the three plans the same way as the Equinox
index service: no key (public API), `COINGECKO_API_KEY` alone (demo, header
`x-cg-demo-api-key`), or `COINGECKO_PLAN=pro` (pro-api host, header `x-cg-pro-api-key`).
It retries 429 and 5xx responses with backoff. The resolver asks
`/coins/{id}/market_chart/range` for the two hours before the deadline; measured on the
keyless API on Dec 3 2026, that window returns 5-minute points within the last day
(the last point landed 1 s before the test deadline) and hourly points for older
deadlines. The page shows spot prices from `/simple/price`, cached for 60 s on the server,
with "Data by CoinGecko API" beside them.
