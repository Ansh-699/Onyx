//! Test-only txoracle stand-in for the onyx mollusk tests. `validate_stat`
//! returns one byte as its bool: the first data byte of the roots account, so
//! a test picks the oracle's answer by what it puts in that account.
#![no_std]

use pinocchio::{
    account_info::AccountInfo, no_allocator, nostd_panic_handler, program::set_return_data,
    program_entrypoint, pubkey::Pubkey, ProgramResult,
};

program_entrypoint!(process);
no_allocator!();
nostd_panic_handler!();

fn process(_program_id: &Pubkey, accounts: &[AccountInfo], _data: &[u8]) -> ProgramResult {
    let answer = accounts.first().map(|a| a.try_borrow_data().map(|d| d.first().copied().unwrap_or(0))).transpose()?.unwrap_or(0);
    set_return_data(&[answer]);
    Ok(())
}
