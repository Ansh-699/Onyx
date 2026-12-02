//! On-chain handlers. Every proof's public inputs are rebuilt here from
//! instruction data and account state; nothing client-supplied is trusted as a
//! public-input array.
use core::mem::size_of;

use groth16_solana::groth16::{Groth16Verifier, Groth16Verifyingkey};
use pinocchio::{
    cpi::{invoke_signed, Seed, Signer},
    error::ProgramError,
    instruction::{InstructionAccount, InstructionView},
    no_allocator, nostd_panic_handler, program_entrypoint, syscalls,
    sysvars::{clock::Clock, Sysvar},
    AccountView, Address, ProgramResult,
};
use pinocchio_system::create_account_with_minimum_balance_signed;

use crate::vk::{BET_PUBLIC_INPUTS, BET_VK, SPEND_PUBLIC_INPUTS, SPEND_VK};
use crate::*;

program_entrypoint!(process);
no_allocator!();
nostd_panic_handler!();

const TOKEN: Address = Address::new_from_array(TOKEN_PROGRAM_ID);
const ZERO32: [u8; 32] = [0u8; 32];

const fn err(code: u32) -> ProgramError {
    ProgramError::Custom(code)
}

fn require(cond: bool, code: u32) -> ProgramResult {
    if cond {
        Ok(())
    } else {
        Err(err(code))
    }
}

fn process(program_id: &Address, accounts: &[AccountView], data: &[u8]) -> ProgramResult {
    let (tag, rest) = data.split_first().ok_or(err(ERR_BAD_DATA))?;
    match *tag {
        IX_VERIFY_BET => verify_raw::<BET_PUBLIC_INPUTS>(rest, &BET_VK),
        IX_VERIFY_SPEND => verify_raw::<SPEND_PUBLIC_INPUTS>(rest, &SPEND_VK),
        IX_POSEIDON => {
            require(!rest.is_empty() && rest.len() % 32 == 0 && rest.len() <= 12 * 32, ERR_BAD_DATA)?;
            let mut inputs = [&[0u8; 32][..]; 12];
            let n = rest.len() / 32;
            for (i, chunk) in rest.chunks_exact(32).enumerate() {
                inputs[i] = chunk;
            }
            return_data(&poseidon(&inputs[..n])?);
            Ok(())
        }
        IX_EXT_DATA_HASH => {
            let ext: &[u8; EXT_DATA_LEN] = rest.try_into().map_err(|_| err(ERR_BAD_DATA))?;
            return_data(&ext_data_hash(ext));
            Ok(())
        }
        IX_INIT_POOL => init_pool(program_id, accounts, rest),
        IX_DEPOSIT => deposit(program_id, accounts, rest),
        IX_OPEN_MARKET => open_market(program_id, accounts, rest),
        IX_BET => bet(program_id, accounts, rest),
        IX_RESOLVE => resolve(program_id, accounts, rest),
        IX_VOID => void(program_id, accounts),
        IX_FINALIZE => finalize(program_id, accounts),
        IX_WITHDRAW | IX_REGISTER | IX_REDEEM | IX_REFUND => spend(program_id, accounts, *tag, rest),
        IX_SET_PAUSE => set_pause(program_id, accounts, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

// ---------- helpers ----------

fn arr32(d: &[u8], at: usize) -> &[u8; 32] {
    d[at..at + 32].try_into().unwrap()
}

fn u64_at(d: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(d[at..at + 8].try_into().unwrap())
}

fn i64_at(d: &[u8], at: usize) -> i64 {
    i64::from_le_bytes(d[at..at + 8].try_into().unwrap())
}

fn now() -> Result<i64, ProgramError> {
    Ok(Clock::get()?.unix_timestamp)
}

/// A program account of type T, identified by owner, exact size and discriminator.
/// Each type is created only at its PDA, so these three pin the account.
fn load<'a, T>(acc: &'a AccountView, program_id: &Address, disc: u8) -> Result<&'a mut T, ProgramError> {
    require(acc.owned_by(program_id) && acc.data_len() == size_of::<T>(), ERR_BAD_ACCOUNT)?;
    // SAFETY: no other borrow of this account is alive in the handler, the size
    // is checked, and T is repr(C) with every field valid for any bytes.
    let data = unsafe { acc.borrow_unchecked_mut() };
    require(data[0] == disc, ERR_BAD_ACCOUNT)?;
    Ok(unsafe { &mut *(data.as_mut_ptr() as *mut T) })
}

fn pda(acc: &AccountView, seeds: &[&[u8]], program_id: &Address) -> Result<u8, ProgramError> {
    let (addr, bump) = Address::find_program_address(seeds, program_id);
    require(acc.address() == &addr, ERR_BAD_ACCOUNT)?;
    Ok(bump)
}

/// Create a program-owned PDA of `space` bytes. Works on a pre-funded address too
/// (transfer the shortfall, assign, allocate), so funding it first blocks nothing.
fn create_pda(acc: &AccountView, payer: &AccountView, space: usize, owner: &Address, seeds: &[Seed]) -> ProgramResult {
    create_account_with_minimum_balance_signed(acc, space, owner, payer, None, &[Signer::from(seeds)])
}

fn token_transfer(from: &AccountView, to: &AccountView, authority: &AccountView, amount: u64, signers: &[Signer]) -> ProgramResult {
    let mut d = [0u8; 9];
    d[0] = 3; // spl-token Transfer
    d[1..].copy_from_slice(&amount.to_le_bytes());
    let metas = [
        InstructionAccount::writable(from.address()),
        InstructionAccount::writable(to.address()),
        InstructionAccount::readonly_signer(authority.address()),
    ];
    invoke_signed(&InstructionView { program_id: &TOKEN, accounts: &metas, data: &d }, &[from, to, authority], signers)
}

/// Pay `amount` out of the vault, signed by the config PDA (the vault's authority).
fn pay_out(vault: &AccountView, to: &AccountView, config_acc: &AccountView, bump: u8, amount: u64) -> ProgramResult {
    let b = [bump];
    let seeds = [Seed::from(SEED_CONFIG), Seed::from(&b)];
    token_transfer(vault, to, config_acc, amount, &[Signer::from(&seeds)])
}

#[inline(never)]
fn verify_proof<const N: usize>(proof: &[u8], inputs: &[[u8; 32]; N], vk: &Groth16Verifyingkey) -> ProgramResult {
    let a: &[u8; 64] = proof[0..64].try_into().unwrap();
    let b: &[u8; 128] = proof[64..192].try_into().unwrap();
    let c: &[u8; 64] = proof[192..256].try_into().unwrap();
    // verify(), not verify_unchecked(): inputs must be < p, or nullifier + p
    // would pass as a second, different-looking nullifier.
    Groth16Verifier::new(a, b, c, inputs, vk).and_then(|mut v| v.verify()).map_err(|_| err(ERR_PROOF))
}

fn verify_raw<const N: usize>(data: &[u8], vk: &Groth16Verifyingkey) -> ProgramResult {
    require(data.len() == PROOF_LEN + 32 * N, ERR_BAD_DATA)?;
    let mut inputs = [[0u8; 32]; N];
    for (dst, src) in inputs.iter_mut().zip(data[PROOF_LEN..].chunks_exact(32)) {
        dst.copy_from_slice(src);
    }
    verify_proof(&data[..PROOF_LEN], &inputs, vk)
}

/// circomlib Poseidon over big-endian field elements. Inputs >= p are rejected.
pub fn poseidon(inputs: &[&[u8]]) -> Result<[u8; 32], ProgramError> {
    let mut out = [0u8; 32];
    // sol_poseidon(parameters = 0 Bn254X5, endianness = 0 big-endian, slices, n, out)
    let rc = unsafe { syscalls::sol_poseidon(0, 0, inputs.as_ptr() as *const u8, inputs.len() as u64, out.as_mut_ptr()) };
    require(rc == 0, ERR_POSEIDON)?;
    Ok(out)
}

/// sha256(extData) with the top three bits cleared: a field element < 2^253.
pub fn ext_data_hash(ext: &[u8; EXT_DATA_LEN]) -> [u8; 32] {
    let mut out = sha256(&[&ext[..]]);
    out[0] &= 0x1f;
    out
}

fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut out = [0u8; 32];
    unsafe { syscalls::sol_sha256(parts.as_ptr() as *const u8, parts.len() as u64, out.as_mut_ptr()) };
    out
}

fn return_data(d: &[u8]) {
    unsafe { syscalls::sol_set_return_data(d.as_ptr(), d.len() as u64) };
}

/// Append leaves, log each as `Program data: "leaf" | index u64 LE | commitment`,
/// then record the new root once.
fn insert_leaves(pool: &mut Pool, leaves: &[&[u8; 32]]) -> ProgramResult {
    let mut root = ZERO32;
    for leaf in leaves {
        let index = pool.next_index;
        require(index < 1 << DEPTH, ERR_TREE_FULL)?;
        let mut cur = **leaf;
        let mut i = index;
        for level in 0..DEPTH {
            cur = if i & 1 == 0 {
                pool.frontier[level] = cur;
                poseidon(&[&cur, &ZEROS[level]])?
            } else {
                poseidon(&[&pool.frontier[level], &cur])?
            };
            i >>= 1;
        }
        root = cur;
        pool.next_index = index + 1;
        let idx = index.to_le_bytes();
        let parts: [&[u8]; 3] = [b"leaf", &idx, &leaf[..]];
        unsafe { syscalls::sol_log_data(parts.as_ptr() as *const u8, 3) };
    }
    pool.root_pos = (pool.root_pos + 1) % ROOT_HISTORY as u64;
    pool.roots[pool.root_pos as usize] = root;
    Ok(())
}

fn known_root(pool: &Pool, root: &[u8; 32]) -> bool {
    *root != ZERO32 && pool.roots.iter().any(|r| r == root)
}

/// Mark a nullifier spent by creating its PDA. Fails if it already exists.
fn spend_nullifier(program_id: &Address, payer: &AccountView, acc: &AccountView, nullifier: &[u8; 32]) -> ProgramResult {
    let bump = pda(acc, &[SEED_NULLIFIER, nullifier], program_id)?;
    require(!acc.owned_by(program_id), ERR_NULLIFIER_SPENT)?;
    let b = [bump];
    create_pda(acc, payer, NULLIFIER_LEN, program_id, &[Seed::from(SEED_NULLIFIER), Seed::from(nullifier), Seed::from(&b)])?;
    unsafe { acc.borrow_unchecked_mut()[0] = DISC_NULLIFIER };
    Ok(())
}

fn in_set(v: u64, set: &[u64; 4]) -> bool {
    v != 0 && set.contains(&v)
}

// ---------- admin ----------

fn init_pool(program_id: &Address, accounts: &[AccountView], d: &[u8]) -> ProgramResult {
    let [admin, config_acc, pool_acc, vault, mint, system, token, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require(d.len() == 152, ERR_BAD_DATA)?;
    require(admin.is_signer(), ERR_UNAUTHORIZED)?;
    require(system.address() == &pinocchio_system::ID && token.address() == &TOKEN, ERR_BAD_ACCOUNT)?;
    let mut denominations = [0u64; 4];
    let mut stakes = [0u64; 4];
    for i in 0..4 {
        denominations[i] = u64_at(d, 64 + 8 * i);
        stakes[i] = u64_at(d, 96 + 8 * i);
    }
    let (max_fee, claim_window, void_grace) = (u64_at(d, 128), i64_at(d, 136), i64_at(d, 144));
    require(denominations.iter().any(|&x| x != 0) && stakes.iter().any(|&x| x != 0), ERR_BAD_AMOUNT)?;
    require(claim_window > 0 && void_grace > 0, ERR_BAD_DATA)?;

    // ponytail: first caller becomes admin. Run init in the deploy script; gate on
    // the upgrade authority if the program is ever deployed where that races.
    let cb = pda(config_acc, &[SEED_CONFIG], program_id)?;
    let pb = pda(pool_acc, &[SEED_POOL], program_id)?;
    let vb = pda(vault, &[SEED_VAULT], program_id)?;
    create_pda(config_acc, admin, size_of::<Config>(), program_id, &[Seed::from(SEED_CONFIG), Seed::from(&[cb])])?;
    create_pda(pool_acc, admin, size_of::<Pool>(), program_id, &[Seed::from(SEED_POOL), Seed::from(&[pb])])?;
    create_pda(vault, admin, 165, &TOKEN, &[Seed::from(SEED_VAULT), Seed::from(&[vb])])?;
    // InitializeAccount3(owner = config PDA); the token program checks the mint.
    let mut ia = [0u8; 33];
    ia[0] = 18;
    ia[1..].copy_from_slice(config_acc.address().as_array());
    let metas = [InstructionAccount::writable(vault.address()), InstructionAccount::readonly(mint.address())];
    invoke_signed(&InstructionView { program_id: &TOKEN, accounts: &metas, data: &ia }, &[vault, mint], &[])?;

    unsafe { config_acc.borrow_unchecked_mut()[0] = DISC_CONFIG };
    let c = load::<Config>(config_acc, program_id, DISC_CONFIG)?;
    c.bump = cb;
    c.admin = admin.address().to_bytes();
    c.guardian = *arr32(d, 0);
    c.resolver = *arr32(d, 32);
    c.usdc_mint = mint.address().to_bytes();
    c.vault = vault.address().to_bytes();
    c.denominations = denominations;
    c.stakes = stakes;
    c.max_fee = max_fee;
    c.claim_window = claim_window;
    c.void_grace = void_grace;

    unsafe { pool_acc.borrow_unchecked_mut()[0] = DISC_POOL };
    let p = load::<Pool>(pool_acc, program_id, DISC_POOL)?;
    p.bump = pb;
    p.roots[0] = ZEROS[DEPTH];
    Ok(())
}

fn set_pause(program_id: &Address, accounts: &[AccountView], d: &[u8]) -> ProgramResult {
    let [signer, config_acc, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require(d.len() == 1 && d[0] <= 1, ERR_BAD_DATA)?;
    let c = load::<Config>(config_acc, program_id, DISC_CONFIG)?;
    let key = signer.address().as_array();
    // The guardian can only pause; only the admin can unpause.
    require(signer.is_signer() && (*key == c.admin || (*key == c.guardian && d[0] == 1)), ERR_UNAUTHORIZED)?;
    c.paused = d[0];
    Ok(())
}

fn open_market(program_id: &Address, accounts: &[AccountView], d: &[u8]) -> ProgramResult {
    let [admin, config_acc, market_acc, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require(d.len() == 57, ERR_BAD_DATA)?;
    let c = load::<Config>(config_acc, program_id, DISC_CONFIG)?;
    require(admin.is_signer() && admin.address().as_array() == &c.admin, ERR_UNAUTHORIZED)?;
    let id = arr32(d, 0);
    let (comparator, strike, close, deadline) = (d[32], u64_at(d, 33), i64_at(d, 41), i64_at(d, 49));
    require(id[0] != 0 && comparator <= CMP_BELOW, ERR_BAD_DATA)?;
    require(now()? < close && close <= deadline, ERR_BAD_DATA)?;

    let index = c.market_count;
    let idx = index.to_le_bytes();
    let bump = pda(market_acc, &[SEED_MARKET, &idx], program_id)?;
    create_pda(market_acc, admin, size_of::<Market>(), program_id, &[Seed::from(SEED_MARKET), Seed::from(&idx), Seed::from(&[bump])])?;
    unsafe { market_acc.borrow_unchecked_mut()[0] = DISC_MARKET };
    let m = load::<Market>(market_acc, program_id, DISC_MARKET)?;
    m.bump = bump;
    m.state = MARKET_OPEN;
    m.comparator = comparator;
    m.index = index;
    m.coingecko_id = *id;
    m.strike = strike;
    m.close_ts = close;
    m.deadline_ts = deadline;
    m.resolver = c.resolver;
    m.params_hash = sha256(&[&params_bytes(id, comparator, strike, close, deadline, &c.resolver)]);
    m.claim_window = c.claim_window;
    m.void_grace = c.void_grace;
    c.market_count = index + 1;
    Ok(())
}

// ---------- market lifecycle ----------

fn resolve(program_id: &Address, accounts: &[AccountView], d: &[u8]) -> ProgramResult {
    let [resolver, market_acc, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require(d.len() == 40, ERR_BAD_DATA)?;
    let m = load::<Market>(market_acc, program_id, DISC_MARKET)?;
    require(resolver.is_signer() && resolver.address().as_array() == &m.resolver, ERR_UNAUTHORIZED)?;
    require(m.state == MARKET_OPEN, ERR_MARKET_STATE)?;
    let t = now()?;
    require(t >= m.deadline_ts, ERR_TOO_EARLY)?;
    require(arr32(d, 8) == &m.params_hash, ERR_PARAMS)?;
    let price = u64_at(d, 0);
    let yes = if m.comparator == CMP_AT_LEAST { price >= m.strike } else { price < m.strike };
    m.outcome = yes as u8;
    m.resolved_price = price;
    m.claim_end = t.checked_add(m.claim_window).ok_or(err(ERR_MATH))?;
    m.state = MARKET_RESOLVED;
    Ok(())
}

/// Anyone: unresolved after deadline + grace, or resolved with no winner registered.
fn void(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [market_acc, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let m = load::<Market>(market_acc, program_id, DISC_MARKET)?;
    let t = now()?;
    let stale = m.state == MARKET_OPEN && t >= m.deadline_ts.saturating_add(m.void_grace);
    let unclaimed = m.state == MARKET_RESOLVED && t >= m.claim_end && m.winning_stake == 0;
    require(stale || unclaimed, ERR_MARKET_STATE)?;
    m.state = MARKET_VOID;
    Ok(())
}

/// Anyone, after the claim window: fixes the payout at total_pool / winning_stake.
fn finalize(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [market_acc, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let m = load::<Market>(market_acc, program_id, DISC_MARKET)?;
    require(m.state == MARKET_RESOLVED && m.winning_stake > 0, ERR_MARKET_STATE)?;
    require(now()? >= m.claim_end, ERR_TOO_EARLY)?;
    m.state = MARKET_FINALIZED;
    Ok(())
}

// ---------- notes ----------

fn deposit(program_id: &Address, accounts: &[AccountView], d: &[u8]) -> ProgramResult {
    let [user, user_token, config_acc, pool_acc, vault, token, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require(d.len() == 40, ERR_BAD_DATA)?;
    let c = load::<Config>(config_acc, program_id, DISC_CONFIG)?;
    require(c.paused == 0, ERR_PAUSED)?;
    require(vault.address().as_array() == &c.vault && token.address() == &TOKEN, ERR_BAD_ACCOUNT)?;
    let amount = u64_at(d, 0);
    require(in_set(amount, &c.denominations), ERR_BAD_AMOUNT)?;
    // The program builds the note, so its amount and asset match what arrives.
    let commitment = poseidon(&[&fe(amount), &fe(1), arr32(d, 8)])?;
    insert_leaves(load::<Pool>(pool_acc, program_id, DISC_POOL)?, &[&commitment])?;
    token_transfer(user_token, vault, user, amount, &[])
}

struct Common<'a> {
    payer: &'a AccountView,
    config_acc: &'a AccountView,
    config: &'a Config,
    pool_acc: &'a AccountView,
    pool: &'a mut Pool,
    vault: &'a AccountView,
    relayer: &'a AccountView,
    nulls: [&'a AccountView; 2],
    target: &'a AccountView,
}

/// SPEND accounts, checked: [payer, config, pool, vault, relayer_token, null0, null1, system, token, target]
fn common<'a>(program_id: &Address, accounts: &'a [AccountView], root: &[u8; 32], fee: u64) -> Result<Common<'a>, ProgramError> {
    let [payer, config_acc, pool_acc, vault, relayer, null0, null1, system, token, target, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let config = load::<Config>(config_acc, program_id, DISC_CONFIG)?;
    require(config.paused == 0, ERR_PAUSED)?;
    require(payer.is_signer(), ERR_UNAUTHORIZED)?;
    require(vault.address().as_array() == &config.vault, ERR_BAD_ACCOUNT)?;
    require(system.address() == &pinocchio_system::ID && token.address() == &TOKEN, ERR_BAD_ACCOUNT)?;
    // A fee needs somewhere to go: the zero address (= system program) means "no relayer".
    require(fee <= config.max_fee && (fee == 0 || relayer.address().as_array() != &ZERO32), ERR_FEE)?;
    let pool = load::<Pool>(pool_acc, program_id, DISC_POOL)?;
    require(known_root(pool, root), ERR_UNKNOWN_ROOT)?;
    Ok(Common { payer, config_acc, config, pool_acc, pool, vault, relayer, nulls: [null0, null1], target })
}

fn bet(program_id: &Address, accounts: &[AccountView], d: &[u8]) -> ProgramResult {
    require(d.len() == BET_DATA_LEN, ERR_BAD_DATA)?;
    let p = PROOF_LEN;
    let (root, n0, n1, out0, out1) = (arr32(d, p), arr32(d, p + 32), arr32(d, p + 64), arr32(d, p + 96), arr32(d, p + 128));
    let (stake, fee) = (u64_at(d, p + 160), u64_at(d, p + 168));
    let x = common(program_id, accounts, root, fee)?;
    require(in_set(stake, &x.config.stakes), ERR_BAD_AMOUNT)?;
    let m = load::<Market>(x.target, program_id, DISC_MARKET)?;
    require(m.state == MARKET_OPEN, ERR_MARKET_STATE)?;
    require(now()? < m.close_ts, ERR_TOO_LATE)?;

    let ext = ext_data_bytes(ACTION_BET, x.pool_acc.address().as_array(), m.index, &ZERO32, x.relayer.address().as_array(), fee, &ZERO32);
    let inputs = [*root, *n0, *n1, *out0, *out1, fe(m.index), fe(stake), fe(fee), ext_data_hash(&ext)];
    verify_proof(&d[..p], &inputs, &BET_VK)?;

    spend_nullifier(program_id, x.payer, x.nulls[0], n0)?;
    spend_nullifier(program_id, x.payer, x.nulls[1], n1)?;
    m.total_pool = m.total_pool.checked_add(stake).ok_or(err(ERR_MATH))?;
    insert_leaves(x.pool, &[out0, out1])?;
    if fee > 0 {
        pay_out(x.vault, x.relayer, x.config_acc, x.config.bump, fee)?;
    }
    Ok(())
}

/// withdraw, register, redeem, refund: the spend circuit with per-action asset rules.
fn spend(program_id: &Address, accounts: &[AccountView], tag: u8, d: &[u8]) -> ProgramResult {
    require(d.len() == SPEND_DATA_LEN, ERR_BAD_DATA)?;
    let p = PROOF_LEN;
    let (root, n0, n1, out) = (arr32(d, p), arr32(d, p + 32), arr32(d, p + 64), arr32(d, p + 96));
    let (exit, fee, mint_inner) = (u64_at(d, p + 128), u64_at(d, p + 136), arr32(d, p + 144));
    let x = common(program_id, accounts, root, fee)?;
    require(exit > 0, ERR_BAD_AMOUNT)?;

    let (action, mode, param, market, recipient, mint) = if tag == IX_WITHDRAW {
        require(*mint_inner == ZERO32, ERR_BAD_DATA)?;
        require(fee <= exit, ERR_FEE)?;
        (ACTION_WITHDRAW, 0, fe(1), 0, x.target.address().to_bytes(), None)
    } else {
        let m = load::<Market>(x.target, program_id, DISC_MARKET)?;
        let idx = fe(m.index);
        match tag {
            IX_REGISTER => {
                require(m.state == MARKET_RESOLVED, ERR_MARKET_STATE)?;
                require(now()? < m.claim_end, ERR_TOO_LATE)?;
                require(fee <= exit, ERR_FEE)?;
                m.winning_stake = m.winning_stake.checked_add(exit).ok_or(err(ERR_MATH))?;
                // The relayer's fee for a claim comes out of the pot.
                m.total_pool = m.total_pool.checked_sub(fee).ok_or(err(ERR_MATH))?;
                let bet_asset = poseidon(&[&fe(2), &idx, &fe(m.outcome as u64)])?;
                let win_asset = poseidon(&[&fe(3), &idx])?;
                (ACTION_REGISTER, 0, bet_asset, m.index, ZERO32, Some((exit, win_asset)))
            }
            IX_REDEEM => {
                require(m.state == MARKET_FINALIZED, ERR_MARKET_STATE)?;
                let pay = payout(exit, m.total_pool, m.winning_stake).ok_or(err(ERR_MATH))?;
                require(fee <= pay, ERR_FEE)?;
                m.paid_out = m.paid_out.checked_add(pay).ok_or(err(ERR_MATH))?;
                require(m.paid_out <= m.total_pool, ERR_MATH)?;
                (ACTION_REDEEM, 0, poseidon(&[&fe(3), &idx])?, m.index, ZERO32, Some((pay - fee, fe(1))))
            }
            _ => {
                require(m.state == MARKET_VOID, ERR_MARKET_STATE)?;
                require(fee <= exit, ERR_FEE)?;
                m.paid_out = m.paid_out.checked_add(exit).ok_or(err(ERR_MATH))?;
                require(m.paid_out <= m.total_pool, ERR_MATH)?;
                // assetMode 1: the circuit hides which side the bet note was on.
                (ACTION_REFUND, 1, idx, m.index, ZERO32, Some((exit - fee, fe(1))))
            }
        }
    };

    let ext = ext_data_bytes(action, x.pool_acc.address().as_array(), market, &recipient, x.relayer.address().as_array(), fee, mint_inner);
    let inputs = [*root, *n0, *n1, *out, fe(mode), param, fe(exit), ext_data_hash(&ext)];
    verify_proof(&d[..p], &inputs, &SPEND_VK)?;

    spend_nullifier(program_id, x.payer, x.nulls[0], n0)?;
    spend_nullifier(program_id, x.payer, x.nulls[1], n1)?;
    match mint {
        Some((amount, asset)) => {
            let minted = poseidon(&[&fe(amount), &asset, mint_inner])?;
            insert_leaves(x.pool, &[out, &minted])?;
        }
        None => {
            insert_leaves(x.pool, &[out])?;
            pay_out(x.vault, x.target, x.config_acc, x.config.bump, exit - fee)?;
        }
    }
    if fee > 0 {
        pay_out(x.vault, x.relayer, x.config_acc, x.config.bump, fee)?;
    }
    Ok(())
}
