//! Onyx shielded betting pool. Gate G0: verify-only instructions that prove a
//! circuits/ Groth16 proof verifies on chain and that the Poseidon syscall
//! matches the circuit's hash. The pool itself (deposit, bet, register,
//! redeem, refund, withdraw) builds on these helpers.
//!
//! Instruction data (first byte = tag):
//!   0 verify_bet    proof(256) || 9 public inputs x 32
//!   1 verify_spend  proof(256) || 8 public inputs x 32
//!   2 poseidon      1..=12 field elements x 32 -> return data: hash(32)
//!   3 ext_data_hash 145 bytes extData           -> return data: hash(32)
//! proof = -A(64) || B(128) || C(64), every value 32-byte big-endian.
#![no_std]

pub mod vk;

pub const PROOF_LEN: usize = 256;
pub const EXT_DATA_LEN: usize = 145;

pub const IX_VERIFY_BET: u8 = 0;
pub const IX_VERIFY_SPEND: u8 = 1;
pub const IX_POSEIDON: u8 = 2;
pub const IX_EXT_DATA_HASH: u8 = 3;

/// Custom error codes.
pub const ERR_BAD_DATA: u32 = 1;
pub const ERR_PROOF: u32 = 2;
pub const ERR_POSEIDON: u32 = 3;

#[cfg(target_os = "solana")]
mod program {
    use groth16_solana::groth16::{Groth16Verifier, Groth16Verifyingkey};
    use pinocchio::{
        error::ProgramError, no_allocator, nostd_panic_handler, program_entrypoint, syscalls, AccountView, Address,
        ProgramResult,
    };

    use super::*;
    use crate::vk::{BET_PUBLIC_INPUTS, BET_VK, SPEND_PUBLIC_INPUTS, SPEND_VK};

    program_entrypoint!(process);
    no_allocator!();
    nostd_panic_handler!();

    fn process(_program_id: &Address, _accounts: &[AccountView], data: &[u8]) -> ProgramResult {
        let (tag, rest) = data.split_first().ok_or(ProgramError::Custom(ERR_BAD_DATA))?;
        match *tag {
            IX_VERIFY_BET => verify::<BET_PUBLIC_INPUTS>(rest, &BET_VK),
            IX_VERIFY_SPEND => verify::<SPEND_PUBLIC_INPUTS>(rest, &SPEND_VK),
            IX_POSEIDON => {
                if rest.is_empty() || rest.len() % 32 != 0 || rest.len() > 12 * 32 {
                    return Err(ProgramError::Custom(ERR_BAD_DATA));
                }
                let mut inputs = [&[0u8; 32][..]; 12];
                let n = rest.len() / 32;
                for (i, chunk) in rest.chunks_exact(32).enumerate() {
                    inputs[i] = chunk;
                }
                return_data(&poseidon(&inputs[..n])?);
                Ok(())
            }
            IX_EXT_DATA_HASH => {
                let ext: &[u8; EXT_DATA_LEN] = rest.try_into().map_err(|_| ProgramError::Custom(ERR_BAD_DATA))?;
                return_data(&ext_data_hash(ext));
                Ok(())
            }
            _ => Err(ProgramError::InvalidInstructionData),
        }
    }

    /// Verify `proof || N public inputs` against `vk`. Inputs must be < p.
    pub fn verify<const N: usize>(data: &[u8], vk: &Groth16Verifyingkey) -> ProgramResult {
        if data.len() != PROOF_LEN + 32 * N {
            return Err(ProgramError::Custom(ERR_BAD_DATA));
        }
        let a: &[u8; 64] = data[0..64].try_into().unwrap();
        let b: &[u8; 128] = data[64..192].try_into().unwrap();
        let c: &[u8; 64] = data[192..256].try_into().unwrap();
        let mut inputs = [[0u8; 32]; N];
        for (dst, src) in inputs.iter_mut().zip(data[PROOF_LEN..].chunks_exact(32)) {
            dst.copy_from_slice(src);
        }
        Groth16Verifier::new(a, b, c, &inputs, vk)
            .and_then(|mut v| v.verify())
            .map_err(|_| ProgramError::Custom(ERR_PROOF))
    }

    /// circomlib Poseidon over big-endian field elements (each < p).
    pub fn poseidon(inputs: &[&[u8]]) -> Result<[u8; 32], ProgramError> {
        let mut out = [0u8; 32];
        // sol_poseidon(parameters = 0 Bn254X5, endianness = 0 big-endian, slice array, len, out)
        let rc = unsafe { syscalls::sol_poseidon(0, 0, inputs.as_ptr() as *const u8, inputs.len() as u64, out.as_mut_ptr()) };
        if rc != 0 {
            return Err(ProgramError::Custom(ERR_POSEIDON));
        }
        Ok(out)
    }

    /// sha256(extData) with the top three bits cleared: a field element < 2^253.
    pub fn ext_data_hash(ext: &[u8; EXT_DATA_LEN]) -> [u8; 32] {
        let mut out = [0u8; 32];
        let slices = [&ext[..]];
        unsafe { syscalls::sol_sha256(slices.as_ptr() as *const u8, 1, out.as_mut_ptr()) };
        out[0] &= 0x1f;
        out
    }

    fn return_data(d: &[u8]) {
        unsafe { syscalls::sol_set_return_data(d.as_ptr(), d.len() as u64) };
    }
}
