//! Gate G0: real circuits/ proofs verify inside the SBF program on LiteSVM,
//! and the Poseidon syscall, light-poseidon and the JS SDK agree.
//! Build first: cargo build-sbf --sbf-out-dir ../../target/deploy

use light_poseidon::{Poseidon, PoseidonBytesHasher};
use litesvm::LiteSVM;
use onyx_shield::*;
use serde_json::Value;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

const ID: solana_keypair::Address = solana_keypair::Address::new_from_array([7u8; 32]);

/// `tests/fixtures/<name>`, or the SDK's shared vectors for a `clients/` path.
fn fixture(name: &str) -> Value {
    let dir = if name.starts_with("clients/") { "../.." } else { "tests/fixtures" };
    let path = format!("{}/{dir}/{name}", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn hex(s: &str) -> Vec<u8> {
    let s = s.trim_start_matches("0x");
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
}

fn hex32(s: &str) -> Vec<u8> {
    let b = hex(s);
    let mut out = vec![0u8; 32 - b.len()];
    out.extend(b);
    out
}

struct Svm {
    svm: LiteSVM,
    payer: Keypair,
}

/// (compute units, return data) of one instruction, or the error.
type Run = Result<(u64, Vec<u8>), String>;

impl Svm {
    fn new() -> Self {
        let mut svm = LiteSVM::new();
        let so = format!("{}/../../target/deploy/onyx_shield.so", env!("CARGO_MANIFEST_DIR"));
        svm.add_program_from_file(ID, so).expect("build the program first: cargo build-sbf --sbf-out-dir ../../target/deploy");
        let payer = Keypair::new();
        svm.airdrop(&payer.pubkey(), 1_000_000_000).unwrap();
        Svm { svm, payer }
    }

    fn run(&mut self, data: Vec<u8>) -> Run {
        let ix = Instruction { program_id: ID, accounts: vec![], data };
        let msg = Message::new(&[ix], Some(&self.payer.pubkey()));
        let tx = Transaction::new(&[&self.payer], msg, self.svm.latest_blockhash());
        let res = self.svm.send_transaction(tx);
        // A fresh blockhash per call, so repeating an instruction is not a duplicate transaction.
        self.svm.expire_blockhash();
        match res {
            Ok(m) => Ok((m.compute_units_consumed, m.return_data.data)),
            Err(e) => Err(format!("{:?}", e.err)),
        }
    }
}

fn proof_ix(tag: u8, p: &Value) -> Vec<u8> {
    let mut data = vec![tag];
    data.extend(hex(p["proof"].as_str().unwrap()));
    for x in p["publicInputs"].as_array().unwrap() {
        data.extend(hex(x.as_str().unwrap()));
    }
    data
}

#[test]
fn real_proofs_verify_on_chain_and_tampering_fails() {
    let proofs = fixture("proofs.json");
    let mut svm = Svm::new();
    for (tag, name, n) in [(IX_VERIFY_BET, "bet", vk::BET_PUBLIC_INPUTS), (IX_VERIFY_SPEND, "spend", vk::SPEND_PUBLIC_INPUTS)] {
        let good = proof_ix(tag, &proofs[name]);
        assert_eq!(good.len(), 1 + PROOF_LEN + 32 * n);
        let (cu, _) = svm.run(good.clone()).unwrap_or_else(|e| panic!("{name} proof rejected: {e}"));
        println!("G0 verify_{name}: {cu} CU ({n} public inputs)");

        // Change the last public input (extDataHash) by one.
        let mut bad = good.clone();
        *bad.last_mut().unwrap() ^= 1;
        assert!(svm.run(bad).is_err(), "{name}: tampered input accepted");
        // Flip a bit of C.
        let mut bad = good.clone();
        bad[1 + 255] ^= 1;
        assert!(svm.run(bad).is_err(), "{name}: tampered proof accepted");
        // A non-negated A, i.e. snarkjs's raw point.
        let mut bad = good.clone();
        let y = &mut bad[1 + 32..1 + 64];
        let q = hex32("30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd47");
        let mut borrow = 0i16;
        for i in (0..32).rev() {
            let d = q[i] as i16 - y[i] as i16 - borrow;
            borrow = (d < 0) as i16;
            y[i] = d.rem_euclid(256) as u8;
        }
        assert!(svm.run(bad).is_err(), "{name}: un-negated A accepted");
        // A nullifier written as nullifier + p: the same scalar to the pairing,
        // different bytes to anything keyed on them (a double spend).
        let mut bad = good.clone();
        let x = &mut bad[1 + PROOF_LEN + 32..1 + PROOF_LEN + 64];
        let r = hex32("30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001");
        let mut carry = 0u16;
        for i in (0..32).rev() {
            let s = x[i] as u16 + r[i] as u16 + carry;
            x[i] = s as u8;
            carry = s >> 8;
        }
        assert_eq!(carry, 0);
        assert!(svm.run(bad).is_err(), "{name}: non-canonical public input accepted");
        // Trailing bytes.
        let mut bad = good.clone();
        bad.push(0);
        assert!(svm.run(bad).is_err(), "{name}: trailing data accepted");
        // The other circuit's key.
        let mut bad = good.clone();
        bad[0] = if tag == IX_VERIFY_BET { IX_VERIFY_SPEND } else { IX_VERIFY_BET };
        assert!(svm.run(bad).is_err(), "{name}: wrong key accepted");
    }
}

#[test]
fn poseidon_syscall_light_poseidon_and_js_agree() {
    let mut svm = Svm::new();
    for v in fixture("clients/shield/test/fixtures/poseidon.json").as_array().unwrap() {
        let inputs: Vec<Vec<u8>> = v["inputs"].as_array().unwrap().iter().map(|x| hex32(x.as_str().unwrap())).collect();
        let want = hex32(v["output"].as_str().unwrap());

        let refs: Vec<&[u8]> = inputs.iter().map(|x| x.as_slice()).collect();
        let host = Poseidon::<ark_bn254::Fr>::new_circom(inputs.len()).unwrap().hash_bytes_be(&refs).unwrap();
        assert_eq!(host.to_vec(), want, "light-poseidon vs JS: {}", v["name"]);

        let mut data = vec![IX_POSEIDON];
        inputs.iter().for_each(|x| data.extend(x));
        let (cu, got) = svm.run(data).unwrap();
        assert_eq!(got, want, "syscall vs JS: {}", v["name"]);
        println!("G0 poseidon {} inputs: {cu} CU", inputs.len());
    }
    // An input >= p is rejected, not reduced.
    let mut data = vec![IX_POSEIDON];
    data.extend([0xffu8; 32]);
    assert!(svm.run(data).is_err());
}

#[test]
fn ext_data_hash_matches_js() {
    let ext = &fixture("proofs.json")["extData"];
    let mut data = vec![IX_EXT_DATA_HASH];
    data.extend(hex(ext["bytes"].as_str().unwrap()));
    assert_eq!(data.len(), 1 + EXT_DATA_LEN);
    let (cu, got) = Svm::new().run(data).unwrap();
    assert_eq!(got, hex32(ext["hash"].as_str().unwrap()));
    println!("G0 ext_data_hash: {cu} CU");
}
