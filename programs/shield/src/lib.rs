//! Onyx shielded betting pool (Pinocchio, no_std, no allocator).
//!
//! USDC notes live as Poseidon commitments in one depth-20 Merkle tree. Bets,
//! claims and withdrawals spend notes with Groth16 proofs from circuits/; the
//! program rebuilds every public input from instruction data and accounts.
//! docs/SHIELD.md describes the accounts, flows and audit boundary.
//!
//! Instruction data: first byte = tag, integers little-endian unless noted.
//! Field elements (roots, nullifiers, commitments, inner) are 32-byte big-endian.
//! proof = -A(64) || B(128) || C(64).
//!
//! Diagnostic, stateless (gate G0):
//!   0 verify_bet    proof || 9 x 32         1 verify_spend proof || 8 x 32
//!   2 poseidon      1..=12 x 32 -> return   3 ext_data_hash 145 bytes -> return
//! Pool: see the IX_* constants and docs/SHIELD.md for accounts and data.
#![no_std]

pub mod vk;

#[cfg(target_os = "solana")]
mod processor;

pub const PROGRAM_ID: [u8; 32] = [
    121, 167, 218, 227, 73, 147, 197, 87, 175, 174, 241, 148, 13, 74, 177, 49, 197, 222, 101, 95, 42, 119, 28, 8, 146,
    27, 126, 198, 123, 30, 2, 73,
]; // 9BtnRvCtCWWQMmAwNSdS8sArDwDsqm828sVMnry7QKv8
pub const TOKEN_PROGRAM_ID: [u8; 32] = [
    6, 221, 246, 225, 215, 101, 161, 147, 217, 203, 225, 70, 206, 235, 121, 172, 28, 180, 133, 237, 95, 91, 55, 145, 58,
    140, 245, 133, 126, 255, 0, 169,
];

pub const PROOF_LEN: usize = 256;
pub const EXT_DATA_LEN: usize = 145;
pub const DEPTH: usize = 20;
pub const ROOT_HISTORY: usize = 64;

pub const IX_VERIFY_BET: u8 = 0;
pub const IX_VERIFY_SPEND: u8 = 1;
pub const IX_POSEIDON: u8 = 2;
pub const IX_EXT_DATA_HASH: u8 = 3;

/// [admin s w, config w, pool w, vault w, usdc_mint, system, token]
/// guardian 32 | resolver 32 | denominations 4 x u64 | stakes 4 x u64 | max_fee u64 | claim_window i64 | void_grace i64
pub const IX_INIT_POOL: u8 = 10;
/// [user s, user_token w, config, pool w, vault w, token]  amount u64 | inner 32
pub const IX_DEPOSIT: u8 = 11;
/// SPEND accounts, target = recipient USDC token account.  SPEND data, mint_inner = 0
pub const IX_WITHDRAW: u8 = 12;
/// [admin s w, config w, market w, system]  coingecko_id 32 | comparator u8 | strike u64 | close i64 | deadline i64
pub const IX_OPEN_MARKET: u8 = 13;
/// SPEND accounts, target = market.  proof | root | null0 | null1 | out0 (bet) | out1 (change) | stake u64 | fee u64
pub const IX_BET: u8 = 14;
/// [resolver s, market w]  price u64 | params_hash 32
pub const IX_RESOLVE: u8 = 15;
/// [market w]
pub const IX_VOID: u8 = 16;
/// SPEND accounts, target = market.  SPEND data
pub const IX_REGISTER: u8 = 17;
/// [market w]
pub const IX_FINALIZE: u8 = 18;
pub const IX_REDEEM: u8 = 19;
pub const IX_REFUND: u8 = 20;
/// [admin or guardian s, config w]  paused u8
pub const IX_SET_PAUSE: u8 = 21;

// SPEND accounts: [payer s w, config, pool w, vault w, relayer_token w, null0 w, null1 w, system, token, target w]
// SPEND data:     proof | root | null0 | null1 | out | exit u64 | fee u64 | mint_inner 32
pub const SPEND_DATA_LEN: usize = PROOF_LEN + 4 * 32 + 16 + 32;
pub const BET_DATA_LEN: usize = PROOF_LEN + 5 * 32 + 16;

/// extData action tags, as in circuits/README.md.
pub const ACTION_BET: u8 = 0;
pub const ACTION_WITHDRAW: u8 = 1;
pub const ACTION_REGISTER: u8 = 2;
pub const ACTION_REDEEM: u8 = 3;
pub const ACTION_REFUND: u8 = 4;

/// Custom error codes.
pub const ERR_BAD_DATA: u32 = 1;
pub const ERR_PROOF: u32 = 2;
pub const ERR_POSEIDON: u32 = 3;
pub const ERR_PAUSED: u32 = 4;
pub const ERR_UNAUTHORIZED: u32 = 5;
pub const ERR_BAD_ACCOUNT: u32 = 6;
pub const ERR_UNKNOWN_ROOT: u32 = 7;
pub const ERR_NULLIFIER_SPENT: u32 = 8;
pub const ERR_BAD_AMOUNT: u32 = 9;
pub const ERR_FEE: u32 = 10;
pub const ERR_MARKET_STATE: u32 = 11;
pub const ERR_TOO_EARLY: u32 = 12;
pub const ERR_TOO_LATE: u32 = 13;
pub const ERR_PARAMS: u32 = 14;
pub const ERR_TREE_FULL: u32 = 15;
pub const ERR_MATH: u32 = 16;

pub const DISC_CONFIG: u8 = 1;
pub const DISC_POOL: u8 = 2;
pub const DISC_MARKET: u8 = 3;
pub const DISC_NULLIFIER: u8 = 4;

pub const MARKET_OPEN: u8 = 0;
pub const MARKET_RESOLVED: u8 = 1;
pub const MARKET_FINALIZED: u8 = 2;
pub const MARKET_VOID: u8 = 3;

/// Outcome 1 ("yes") when price >= strike.
pub const CMP_AT_LEAST: u8 = 0;
/// Outcome 1 ("yes") when price < strike.
pub const CMP_BELOW: u8 = 1;

pub const SEED_CONFIG: &[u8] = b"config";
pub const SEED_POOL: &[u8] = b"pool";
pub const SEED_VAULT: &[u8] = b"vault";
pub const SEED_MARKET: &[u8] = b"market";
pub const SEED_NULLIFIER: &[u8] = b"nullifier";
/// Nullifier accounts hold one byte, the discriminator.
pub const NULLIFIER_LEN: usize = 1;

/// PDA ["config"]. Also the vault's token authority.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Config {
    pub disc: u8,
    pub bump: u8,
    pub paused: u8,
    pub _pad: [u8; 5],
    pub admin: [u8; 32],
    /// Can set paused = 1, nothing else.
    pub guardian: [u8; 32],
    /// Copied into each market at open_market; only it can resolve that market.
    pub resolver: [u8; 32],
    pub usdc_mint: [u8; 32],
    pub vault: [u8; 32],
    /// Allowed deposit sizes (0 = unused slot).
    pub denominations: [u64; 4],
    /// Allowed bet stakes (0 = unused slot).
    pub stakes: [u64; 4],
    /// Cap on the relayer fee of any one action.
    pub max_fee: u64,
    pub claim_window: i64,
    pub void_grace: i64,
    pub market_count: u64,
}

/// PDA ["pool"]: the note tree's frontier and the last 64 roots.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Pool {
    pub disc: u8,
    pub bump: u8,
    pub _pad: [u8; 6],
    pub next_index: u64,
    /// Slot in `roots` holding the current root.
    pub root_pos: u64,
    /// frontier[i] = the latest left child at level i.
    pub frontier: [[u8; 32]; DEPTH],
    pub roots: [[u8; 32]; ROOT_HISTORY],
}

/// PDA ["market", index u64 LE].
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Market {
    pub disc: u8,
    pub bump: u8,
    pub state: u8,
    pub outcome: u8,
    pub comparator: u8,
    pub _pad: [u8; 3],
    pub index: u64,
    /// CoinGecko coin id, ASCII, zero padded.
    pub coingecko_id: [u8; 32],
    /// USD x 1e9.
    pub strike: u64,
    pub close_ts: i64,
    pub deadline_ts: i64,
    pub resolver: [u8; 32],
    /// sha256(params_bytes): what the resolver must sign for.
    pub params_hash: [u8; 32],
    pub claim_window: i64,
    pub void_grace: i64,
    /// USDC staked, less register fees.
    pub total_pool: u64,
    /// Winning stake registered inside the claim window.
    pub winning_stake: u64,
    /// USDC returned to notes by redeem and refund.
    pub paid_out: u64,
    pub resolved_price: u64,
    pub claim_end: i64,
}

/// coingecko_id 32 | comparator u8 | strike u64 LE | close i64 LE | deadline i64 LE | resolver 32
pub const PARAMS_LEN: usize = 32 + 1 + 8 + 8 + 8 + 32;

pub fn params_bytes(id: &[u8; 32], comparator: u8, strike: u64, close: i64, deadline: i64, resolver: &[u8; 32]) -> [u8; PARAMS_LEN] {
    let mut b = [0u8; PARAMS_LEN];
    b[..32].copy_from_slice(id);
    b[32] = comparator;
    b[33..41].copy_from_slice(&strike.to_le_bytes());
    b[41..49].copy_from_slice(&close.to_le_bytes());
    b[49..57].copy_from_slice(&deadline.to_le_bytes());
    b[57..].copy_from_slice(resolver);
    b
}

/// action u8 | pool 32 | market u64 BE | recipient 32 | relayer 32 | fee u64 BE | mint_inner 32
pub fn ext_data_bytes(action: u8, pool: &[u8; 32], market: u64, recipient: &[u8; 32], relayer: &[u8; 32], fee: u64, mint_inner: &[u8; 32]) -> [u8; EXT_DATA_LEN] {
    let mut b = [0u8; EXT_DATA_LEN];
    b[0] = action;
    b[1..33].copy_from_slice(pool);
    b[33..41].copy_from_slice(&market.to_be_bytes());
    b[41..73].copy_from_slice(recipient);
    b[73..105].copy_from_slice(relayer);
    b[105..113].copy_from_slice(&fee.to_be_bytes());
    b[113..].copy_from_slice(mint_inner);
    b
}

/// A u64 as a 32-byte big-endian field element.
pub fn fe(v: u64) -> [u8; 32] {
    let mut b = [0u8; 32];
    b[24..].copy_from_slice(&v.to_be_bytes());
    b
}

/// floor(exit x pool / winning) in u128. None if winning is 0 or the result overflows u64.
pub fn payout(exit: u64, pool: u64, winning: u64) -> Option<u64> {
    if winning == 0 {
        return None;
    }
    u64::try_from((exit as u128) * (pool as u128) / (winning as u128)).ok()
}

const fn h(s: &str) -> [u8; 32] {
    let s = s.as_bytes();
    let mut out = [0u8; 32];
    let mut i = 0;
    while i < 32 {
        out[i] = (nib(s[2 * i]) << 4) | nib(s[2 * i + 1]);
        i += 1;
    }
    out
}

const fn nib(c: u8) -> u8 {
    match c {
        b'0'..=b'9' => c - b'0',
        _ => c - b'a' + 10,
    }
}

/// ZEROS[0] = 0, ZEROS[i+1] = Poseidon(ZEROS[i], ZEROS[i]); from clients/shield/src/tree.ts.
pub const ZEROS: [[u8; 32]; DEPTH + 1] = [
    h("0000000000000000000000000000000000000000000000000000000000000000"),
    h("2098f5fb9e239eab3ceac3f27b81e481dc3124d55ffed523a839ee8446b64864"),
    h("1069673dcdb12263df301a6ff584a7ec261a44cb9dc68df067a4774460b1f1e1"),
    h("18f43331537ee2af2e3d758d50f72106467c6eea50371dd528d57eb2b856d238"),
    h("07f9d837cb17b0d36320ffe93ba52345f1b728571a568265caac97559dbc952a"),
    h("2b94cf5e8746b3f5c9631f4c5df32907a699c58c94b2ad4d7b5cec1639183f55"),
    h("2dee93c5a666459646ea7d22cca9e1bcfed71e6951b953611d11dda32ea09d78"),
    h("078295e5a22b84e982cf601eb639597b8b0515a88cb5ac7fa8a4aabe3c87349d"),
    h("2fa5e5f18f6027a6501bec864564472a616b2e274a41211a444cbe3a99f3cc61"),
    h("0e884376d0d8fd21ecb780389e941f66e45e7acce3e228ab3e2156a614fcd747"),
    h("1b7201da72494f1e28717ad1a52eb469f95892f957713533de6175e5da190af2"),
    h("1f8d8822725e36385200c0b201249819a6e6e1e4650808b5bebc6bface7d7636"),
    h("2c5d82f66c914bafb9701589ba8cfcfb6162b0a12acf88a8d0879a0471b5f85a"),
    h("14c54148a0940bb820957f5adf3fa1134ef5c4aaa113f4646458f270e0bfbfd0"),
    h("190d33b12f986f961e10c0ee44d8b9af11be25588cad89d416118e4bf4ebe80c"),
    h("22f98aa9ce704152ac17354914ad73ed1167ae6596af510aa5b3649325e06c92"),
    h("2a7c7c9b6ce5880b9f6f228d72bf6a575a526f29c66ecceef8b753d38bba7323"),
    h("2e8186e558698ec1c67af9c14d463ffc470043c9c2988b954d75dd643f36b992"),
    h("0f57c5571e9a4eab49e2c8cf050dae948aef6ead647392273546249d1c1ff10f"),
    h("1830ee67b5fb554ad5f63d4388800e1cfe78e310697d46e43c9ce36134f72cca"),
    h("2134e76ac5d21aab186c2be1dd8f84ee880a1e46eaf712f9d371b6df22191f3e"),
];
