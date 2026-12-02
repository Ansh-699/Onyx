//! settle_market (disc 5): resolve the market trustlessly via CPI validate_stat.
//!
//! Permissionless: any signer (keeper OR user) may submit. The submitter has NO
//! fund authority — this only flips the outcome based on the oracle's bool.
//!
//! Accounts: [0] submitter (S,W) · [1] config · [2] market (W)
//!           · [3] txoracle program · [4] daily_scores_merkle_roots PDA (ro)
//! Args: borsh(ValidateStatArgs)  — the exact validate_stat payload (no leading
//!       ONYX disc; the entrypoint already stripped byte 0). We deserialize it,
//!       re-encode with the txoracle discriminator, and CPI.
//!
//! Binding: the payload must prove exactly the market's stored terms (fixture,
//! stat keys, op, comparison, threshold), and settlement opens only once the
//! deadline (kickoff) has passed, with a proof batch timestamped at or after
//! it. Without this anyone could pick the predicate and settle to either side.
//!
//! Determinism: same proof in => same bool out => same outcome. No admin
//! discretion. A CPI error / missing return data is TRANSIENT (retry), never a
//! loss; only validate_stat == false is an expected-negative (side B wins).

use borsh::BorshDeserialize;
use pinocchio::{
    account_info::AccountInfo,
    pubkey::Pubkey,
    sysvars::{clock::Clock, Sysvar},
    ProgramResult,
};

use crate::constants::*;
use crate::cpi::txoracle::{
    comparison_from_u8, op_from_u8, validate_stat, ValidateOutcome, ValidateStatArgs,
};
use crate::error::OnyxError;
use crate::state::config::Config;
use crate::state::market::{Market, MarketTerms};

/// Reject any payload that does not prove this market's own terms, and any
/// settlement before the deadline. `now` is unix seconds; TxLINE stamps are ms.
pub(crate) fn check_bound(terms: &MarketTerms, v: &ValidateStatArgs, now: i64) -> Result<(), OnyxError> {
    if now < terms.deadline {
        return Err(OnyxError::SettleTooEarly);
    }
    let deadline_ms = terms.deadline.checked_mul(1000).ok_or(OnyxError::ArithmeticOverflow)?;
    // txoracle requires ts == the batch's min_timestamp; check both anyway.
    if v.ts < deadline_ms || v.fixture_summary.update_stats.min_timestamp < deadline_ms {
        return Err(OnyxError::SettleTooEarly);
    }
    let same = v.fixture_summary.fixture_id as u64 == terms.fixture_id
        && v.stat_a.stat_to_prove.key == terms.stat_a_key
        && i64::from(v.predicate.threshold) == terms.threshold
        && v.predicate.comparison == comparison_from_u8(terms.predicate).map_err(|_| OnyxError::BadParams)?
        && v.op == op_from_u8(terms.op).map_err(|_| OnyxError::BadParams)?
        && match (&v.op, &v.stat_b) {
            (None, None) => true,
            (Some(_), Some(b)) => b.stat_to_prove.key == terms.stat_b_key,
            _ => false,
        };
    if !same {
        return Err(OnyxError::ProofMismatch);
    }
    Ok(())
}

pub fn process(program_id: &Pubkey, accounts: &[AccountInfo], args: &[u8]) -> ProgramResult {
    let [submitter, config_ai, market_ai, txoracle_ai, roots_ai, ..] = accounts else {
        return Err(OnyxError::InvalidInstructionData.into());
    };

    if !submitter.is_signer() {
        return Err(OnyxError::MissingSignature.into());
    }

    // Config guard: the passed txoracle program must match the configured one.
    {
        let mut cdata = config_ai.try_borrow_mut_data()?;
        let config = Config::load_checked(&mut cdata, config_ai.key(), program_id)?;
        if &config.txoracle_program() != txoracle_ai.key() {
            return Err(OnyxError::Unauthorized.into());
        }
    }

    // Market must be Open/Live (not already settling/settled).
    let terms = {
        let mut mdata = market_ai.try_borrow_mut_data()?;
        let market = Market::load(&mut mdata)?;
        let status = market.status();
        if status != STATUS_OPEN && status != STATUS_LIVE {
            return Err(OnyxError::WrongStatus.into());
        }
        market.terms()
    };

    // Decode the validate_stat payload supplied by the submitter and bind it
    // to the market before it reaches the oracle.
    let vargs = ValidateStatArgs::try_from_slice(args)
        .map_err(|_| OnyxError::InvalidInstructionData)?;
    check_bound(&terms, &vargs, Clock::get()?.unix_timestamp)?;

    // Atomic status flip to Settling BEFORE the CPI (checks-effects-interactions).
    // If the CPI errors, the whole tx reverts and status returns to Open/Live.
    {
        let mut mdata = market_ai.try_borrow_mut_data()?;
        let mut market = Market::load(&mut mdata)?;
        market.set_status(STATUS_SETTLING);
    }

    // CPI into txoracle validate_stat and read the boolean result.
    // NOTE: this borrows no ONYX account data across the invoke.
    let outcome = validate_stat(txoracle_ai, roots_ai, &vargs)?;

    // Map the boolean to an outcome. Side A = "predicate holds".
    let ValidateOutcome::Predicate(holds) = outcome;
    let outcome_code = if holds { OUTCOME_SIDE_A } else { OUTCOME_SIDE_B };

    {
        let mut mdata = market_ai.try_borrow_mut_data()?;
        let mut market = Market::load(&mut mdata)?;
        market.set_outcome(outcome_code);
        market.set_status(STATUS_SETTLED);
    }

    Ok(())
}

#[cfg(all(test, not(target_os = "solana")))]
mod tests {
    //! Real SBF execution (target/deploy/onyx.so) with a stub oracle
    //! (target/deploy/txoracle_stub.so, built from tests/txoracle-stub) whose
    //! answer is the first byte of the roots account. The stub always answers,
    //! so each rejection below comes from onyx's own binding, not the oracle.

    use mollusk_svm::{program::create_program_account_loader_v3, result::Check, Mollusk};
    use solana_account::Account;
    use solana_clock::Clock;
    use solana_instruction::{AccountMeta, Instruction};
    use solana_program_error::ProgramError as SvmProgramError;
    use solana_pubkey::Pubkey;
    use solana_rent::Rent;

    use crate::constants::*;
    use crate::cpi::txoracle::*;
    use crate::error::OnyxError;
    use crate::state::config::CONFIG_LEN;
    use crate::state::market::{MarketTerms, MARKET_LEN};

    const PROGRAM_ID: Pubkey = Pubkey::new_from_array(crate::ID);
    const DEADLINE: i64 = 1_800_000_000;
    const TERMS: MarketTerms = MarketTerms {
        fixture_id: 18_179_550,
        stat_a_key: 7,
        stat_b_key: 8,
        op: OP_ADD,
        predicate: CMP_GREATER_THAN,
        threshold: 9,
        deadline: DEADLINE,
    };

    fn market_bytes(t: &MarketTerms, status: u8) -> Vec<u8> {
        let mut b = vec![0u8; MARKET_LEN];
        crate::state::market::Market::from_bytes(&mut b)
            .unwrap()
            .initialize(t, &crate::instructions::compute_params_hash(t), 1, status, 255, 255);
        b
    }

    fn stat(key: u32) -> StatTerm {
        StatTerm {
            stat_to_prove: ScoreStat { key, value: 5, period: 0 },
            event_stat_root: [3u8; 32],
            stat_proof: vec![],
        }
    }

    /// A payload that proves exactly TERMS, from a batch 1 h after kickoff.
    fn bound_args() -> ValidateStatArgs {
        let ts = (DEADLINE + 3600) * 1000;
        ValidateStatArgs {
            ts,
            fixture_summary: ScoresBatchSummary {
                fixture_id: TERMS.fixture_id as i64,
                update_stats: ScoresUpdateStats { update_count: 1, min_timestamp: ts, max_timestamp: ts },
                events_sub_tree_root: [1u8; 32],
            },
            fixture_proof: vec![],
            main_tree_proof: vec![],
            predicate: TraderPredicate { threshold: TERMS.threshold as i32, comparison: Comparison::GreaterThan },
            stat_a: stat(TERMS.stat_a_key),
            stat_b: Some(stat(TERMS.stat_b_key)),
            op: Some(BinaryExpression::Add),
        }
    }

    struct Env {
        mollusk: Mollusk,
        stub: Pubkey,
        config: Pubkey,
    }

    fn env(now: i64) -> Env {
        unsafe {
            std::env::set_var("SBF_OUT_DIR", concat!(env!("CARGO_MANIFEST_DIR"), "/target/deploy"));
        }
        let mut mollusk = Mollusk::new(&PROGRAM_ID, "onyx");
        let stub = Pubkey::new_unique();
        mollusk.add_program(&stub, "txoracle_stub");
        mollusk.sysvars.clock = Clock { unix_timestamp: now, ..Clock::default() };
        let (config, _) = Pubkey::find_program_address(&[SEED_CONFIG], &PROGRAM_ID);
        Env { mollusk, stub, config }
    }

    impl Env {
        /// Run settle_market; returns the market's (status, outcome) on success.
        fn settle(&self, market: Vec<u8>, args: &ValidateStatArgs, oracle_says: u8, check: Check) -> (u8, u8) {
            let rent = Rent::default();
            let submitter = Pubkey::new_unique();
            let market_key = Pubkey::new_unique();
            let roots = Pubkey::new_unique();
            let mut config = vec![0u8; CONFIG_LEN];
            config[0] = DISC_CONFIG;
            config[72..104].copy_from_slice(self.stub.as_ref());
            let owned = |data: Vec<u8>| Account {
                lamports: rent.minimum_balance(data.len()),
                data,
                owner: PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
            };
            let accounts = vec![
                (submitter, Account::new(1_000_000_000, 0, &solana_system_interface::program::ID)),
                (self.config, owned(config)),
                (market_key, owned(market)),
                (self.stub, create_program_account_loader_v3(&self.stub)),
                (roots, Account { data: vec![oracle_says], ..Account::new(1_000_000, 1, &self.stub) }),
            ];
            let mut data = vec![IX_SETTLE_MARKET];
            data.extend(borsh::to_vec(args).unwrap());
            let ix = Instruction {
                program_id: PROGRAM_ID,
                accounts: vec![
                    AccountMeta::new(submitter, true),
                    AccountMeta::new_readonly(self.config, false),
                    AccountMeta::new(market_key, false),
                    AccountMeta::new_readonly(self.stub, false),
                    AccountMeta::new_readonly(roots, false),
                ],
                data,
            };
            let res = self.mollusk.process_and_validate_instruction(&ix, &accounts, &[check]);
            let m = &res.resulting_accounts[2].1.data;
            (m[26], m[27])
        }
    }

    fn err(e: OnyxError) -> Check<'static> {
        Check::err(SvmProgramError::Custom(e as u32))
    }

    #[test]
    fn settles_a_bound_payload_after_the_deadline() {
        let e = env(DEADLINE + 7200);
        let m = market_bytes(&TERMS, STATUS_OPEN);
        assert_eq!(e.settle(m.clone(), &bound_args(), 1, Check::success()), (STATUS_SETTLED, OUTCOME_SIDE_A));
        assert_eq!(e.settle(m, &bound_args(), 0, Check::success()), (STATUS_SETTLED, OUTCOME_SIDE_B));
    }

    #[test]
    fn rejects_a_payload_for_other_terms() {
        let e = env(DEADLINE + 7200);
        let foreign: [fn(&mut ValidateStatArgs); 8] = [
            |a| a.fixture_summary.fixture_id += 1,
            |a| a.stat_a.stat_to_prove.key = 1,
            |a| a.predicate.threshold -= 1,
            |a| a.predicate.comparison = Comparison::LessThan,
            |a| a.op = Some(BinaryExpression::Subtract),
            |a| a.stat_b.as_mut().unwrap().stat_to_prove.key = 1,
            |a| a.stat_b = None,
            |a| {
                a.op = None;
                a.stat_b = None;
            },
        ];
        for (i, f) in foreign.iter().enumerate() {
            let mut a = bound_args();
            f(&mut a);
            let (status, _) = e.settle(market_bytes(&TERMS, STATUS_OPEN), &a, 1, err(OnyxError::ProofMismatch));
            assert_eq!(status, STATUS_OPEN, "foreign payload #{i} changed the market");
        }
    }

    #[test]
    fn single_stat_market_rejects_a_second_stat() {
        let e = env(DEADLINE + 7200);
        let t = MarketTerms { op: OP_NONE, stat_b_key: 0, ..TERMS };
        let mut a = bound_args();
        a.op = None;
        a.stat_b = None;
        e.settle(market_bytes(&t, STATUS_OPEN), &a, 1, Check::success());
        a.stat_b = Some(stat(0));
        e.settle(market_bytes(&t, STATUS_OPEN), &a, 1, err(OnyxError::ProofMismatch));
    }

    #[test]
    fn rejects_settling_before_the_deadline() {
        let e = env(DEADLINE - 1);
        e.settle(market_bytes(&TERMS, STATUS_OPEN), &bound_args(), 1, err(OnyxError::SettleTooEarly));
        // The deadline second itself is settleable.
        let e = env(DEADLINE);
        e.settle(market_bytes(&TERMS, STATUS_LIVE), &bound_args(), 1, Check::success());
    }

    #[test]
    fn rejects_a_proof_stamped_before_the_deadline() {
        let e = env(DEADLINE + 7200);
        let early = DEADLINE * 1000 - 1;
        let mut a = bound_args();
        a.ts = early;
        e.settle(market_bytes(&TERMS, STATUS_OPEN), &a, 1, err(OnyxError::SettleTooEarly));
        let mut a = bound_args();
        a.fixture_summary.update_stats.min_timestamp = early;
        e.settle(market_bytes(&TERMS, STATUS_OPEN), &a, 1, err(OnyxError::SettleTooEarly));
    }

    #[test]
    fn rejects_an_already_settled_market() {
        let e = env(DEADLINE + 7200);
        for s in [STATUS_SETTLING, STATUS_SETTLED, STATUS_CLAIMED, STATUS_REFUNDED] {
            e.settle(market_bytes(&TERMS, s), &bound_args(), 0, err(OnyxError::WrongStatus));
        }
    }
}
