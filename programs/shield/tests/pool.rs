//! The shielded pool on LiteSVM with real proofs. tests/fixtures/pool.json is a
//! seeded four-user run (clients/shield/scripts/pool-fixtures.ts) carrying a
//! shadow ledger computed in JS; `full_run` replays it and checks the program
//! against that ledger after every step. The other tests replay a prefix and
//! then attack one rule. Build first: cargo build-sbf --sbf-out-dir ../../target/deploy
use std::collections::BTreeMap;

use litesvm::LiteSVM;
use onyx_shield::*;
use serde_json::Value;
use solana_account::Account;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::{Address, Keypair};
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

const ID: Address = Address::new_from_array(PROGRAM_ID);
const TOKEN: Address = Address::new_from_array(TOKEN_PROGRAM_ID);
const SYSTEM: Address = Address::new_from_array([0; 32]);
const MINT: Address = Address::new_from_array([9; 32]);
const COMPUTE_BUDGET: Address = Address::from_str_const("ComputeBudget111111111111111111111111111111");

fn fixture() -> Value {
    let path = format!("{}/tests/fixtures/pool.json", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn hex(s: &str) -> Vec<u8> {
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
}

fn addr(s: &str) -> Address {
    Address::new_from_array(hex(s).try_into().unwrap())
}

fn num(v: &Value) -> u64 {
    v.as_str().map(|s| s.parse().unwrap()).unwrap_or_else(|| v.as_u64().unwrap())
}

fn pda(seeds: &[&[u8]]) -> Address {
    Address::find_program_address(seeds, &ID).0
}

fn market_pda(i: u64) -> Address {
    pda(&[SEED_MARKET, &i.to_le_bytes()])
}

fn user_token(u: u64) -> Address {
    Address::new_from_array([40 + u as u8; 32])
}

fn token_account(owner: &Address, amount: u64) -> Account {
    // spl-token Account: mint 32 | owner 32 | amount 8 | delegate 36 | state 1 | is_native 12 | delegated 8 | close_authority 36
    let mut d = vec![0u8; 165];
    d[..32].copy_from_slice(MINT.as_ref());
    d[32..64].copy_from_slice(owner.as_ref());
    d[64..72].copy_from_slice(&amount.to_le_bytes());
    d[108] = 1;
    Account { lamports: 2_039_280, data: d, owner: TOKEN, executable: false, rent_epoch: 0 }
}

fn read<T: Copy>(svm: &LiteSVM, a: &Address) -> T {
    let acc = svm.get_account(a).unwrap();
    assert_eq!(acc.data.len(), std::mem::size_of::<T>());
    unsafe { std::ptr::read_unaligned(acc.data.as_ptr() as *const T) }
}

/// Program error code of a failed transaction.
type Res = Result<Meta, u32>;

#[derive(Debug)]
struct Meta {
    cu: u64,
    bytes: usize,
    logs: Vec<String>,
}

struct Env {
    svm: LiteSVM,
    fx: Value,
    admin: Keypair,
    guardian: Keypair,
    resolver: Keypair,
    payer: Keypair,
    users: Vec<Keypair>,
    /// Max compute units and transaction bytes per op kind.
    stats: BTreeMap<String, (u64, usize)>,
}

impl Env {
    fn new() -> Self {
        let mut svm = LiteSVM::new();
        let so = format!("{}/../../target/deploy/onyx_shield.so", env!("CARGO_MANIFEST_DIR"));
        svm.add_program_from_file(ID, so).expect("build the program first: cargo build-sbf --sbf-out-dir ../../target/deploy");
        let fx = fixture();
        let (admin, guardian, resolver, payer) = (Keypair::new(), Keypair::new(), Keypair::new(), Keypair::new());
        for k in [&admin, &guardian, &resolver, &payer] {
            svm.airdrop(&k.pubkey(), 100_000_000_000).unwrap();
        }
        // Mint: no authority, supply 0, 6 decimals, initialized.
        let mut mint = vec![0u8; 82];
        mint[44] = 6;
        mint[45] = 1;
        svm.set_account(MINT, Account { lamports: 1_461_600, data: mint, owner: TOKEN, executable: false, rent_epoch: 0 }).unwrap();
        let users: Vec<Keypair> = (0..4).map(|_| Keypair::new()).collect();
        for (u, k) in users.iter().enumerate() {
            svm.airdrop(&k.pubkey(), 1_000_000_000).unwrap();
            svm.set_account(user_token(u as u64), token_account(&k.pubkey(), 1_000_000_000)).unwrap();
            svm.set_account(Address::new_from_array([20 + u as u8; 32]), token_account(&Keypair::new().pubkey(), 0)).unwrap();
        }
        svm.set_account(addr(fx["relayer"].as_str().unwrap()), token_account(&Keypair::new().pubkey(), 0)).unwrap();
        let mut env = Env { svm, fx, admin, guardian, resolver, payer, users, stats: BTreeMap::new() };
        env.set_clock(num(&env.fx["t0"]) as i64);
        env.init_pool().unwrap();
        for m in env.fx["markets"].clone().as_array().unwrap() {
            env.open_market(m).unwrap();
        }
        env
    }

    fn set_clock(&mut self, ts: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp = ts;
        self.svm.set_sysvar(&c);
    }

    fn send(&mut self, ix: Instruction, signers: &[&Keypair]) -> Res {
        let mut limit = vec![2u8];
        limit.extend(400_000u32.to_le_bytes());
        let budget = Instruction { program_id: COMPUTE_BUDGET, accounts: vec![], data: limit };
        let msg = Message::new(&[budget, ix], Some(&signers[0].pubkey()));
        let bytes = 1 + 64 * msg.header.num_required_signatures as usize + msg.serialize().len();
        let tx = Transaction::new(signers, msg, self.svm.latest_blockhash());
        let res = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        match res {
            Ok(m) => Ok(Meta { cu: m.compute_units_consumed, bytes, logs: m.logs }),
            Err(e) => {
                let s = format!("{:?}", e.err);
                Err(s.split("Custom(").nth(1).and_then(|r| r.split(')').next()).and_then(|n| n.parse().ok()).unwrap_or_else(|| panic!("not a custom error: {s}\n{}", e.meta.pretty_logs())))
            }
        }
    }

    fn init_pool(&mut self) -> Res {
        let c = &self.fx["config"];
        let mut d = vec![IX_INIT_POOL];
        d.extend(self.guardian.pubkey().as_ref());
        d.extend(self.resolver.pubkey().as_ref());
        for key in ["denominations", "stakes"] {
            let v: Vec<u64> = c[key].as_array().unwrap().iter().map(num).collect();
            (0..4).for_each(|i| d.extend(v.get(i).copied().unwrap_or(0).to_le_bytes()));
        }
        d.extend(num(&c["maxFee"]).to_le_bytes());
        d.extend(num(&c["claimWindow"]).to_le_bytes());
        d.extend(num(&c["voidGrace"]).to_le_bytes());
        let accounts = vec![
            AccountMeta::new(self.admin.pubkey(), true),
            AccountMeta::new(pda(&[SEED_CONFIG]), false),
            AccountMeta::new(pda(&[SEED_POOL]), false),
            AccountMeta::new(pda(&[SEED_VAULT]), false),
            AccountMeta::new_readonly(MINT, false),
            AccountMeta::new_readonly(SYSTEM, false),
            AccountMeta::new_readonly(TOKEN, false),
        ];
        let admin = self.admin.insecure_clone();
        self.send(Instruction { program_id: ID, accounts, data: d }, &[&admin])
    }

    fn open_market(&mut self, m: &Value) -> Res {
        let index = read::<Config>(&self.svm, &pda(&[SEED_CONFIG])).market_count;
        let mut id = [0u8; 32];
        let s = m["coingeckoId"].as_str().unwrap().as_bytes();
        id[..s.len()].copy_from_slice(s);
        let mut d = vec![IX_OPEN_MARKET];
        d.extend(id);
        d.push(m["comparator"].as_u64().unwrap() as u8);
        for k in ["strike", "closeTs", "deadlineTs"] {
            d.extend(num(&m[k]).to_le_bytes());
        }
        let accounts = vec![
            AccountMeta::new(self.admin.pubkey(), true),
            AccountMeta::new(pda(&[SEED_CONFIG]), false),
            AccountMeta::new(market_pda(index), false),
            AccountMeta::new_readonly(SYSTEM, false),
        ];
        let admin = self.admin.insecure_clone();
        self.send(Instruction { program_id: ID, accounts, data: d }, &[&admin])
    }

    fn deposit_ix(&self, u: u64, amount: u64, inner: &[u8]) -> Instruction {
        let mut d = vec![IX_DEPOSIT];
        d.extend(amount.to_le_bytes());
        d.extend(inner);
        Instruction {
            program_id: ID,
            accounts: vec![
                AccountMeta::new_readonly(self.users[u as usize].pubkey(), true),
                AccountMeta::new(user_token(u), false),
                AccountMeta::new_readonly(pda(&[SEED_CONFIG]), false),
                AccountMeta::new(pda(&[SEED_POOL]), false),
                AccountMeta::new(pda(&[SEED_VAULT]), false),
                AccountMeta::new_readonly(TOKEN, false),
            ],
            data: d,
        }
    }

    fn deposit(&mut self, u: u64, amount: u64, inner: &[u8]) -> Res {
        let ix = self.deposit_ix(u, amount, inner);
        let user = self.users[u as usize].insecure_clone();
        self.send(ix, &[&user])
    }

    /// Bet and spend accounts for a fixture op, with `target` overridable.
    fn proof_ix(&self, op: &Value, target: Option<Address>) -> Instruction {
        let nulls: Vec<Address> = op["nullifiers"].as_array().unwrap().iter().map(|n| pda(&[SEED_NULLIFIER, &hex(n.as_str().unwrap())])).collect();
        let relayer = addr(op["relayer"].as_str().unwrap());
        let target = target.unwrap_or_else(|| match op.get("recipient") {
            Some(r) => addr(r.as_str().unwrap()),
            None => market_pda(op["market"].as_u64().unwrap()),
        });
        Instruction {
            program_id: ID,
            accounts: vec![
                AccountMeta::new(self.payer.pubkey(), true),
                AccountMeta::new_readonly(pda(&[SEED_CONFIG]), false),
                AccountMeta::new(pda(&[SEED_POOL]), false),
                AccountMeta::new(pda(&[SEED_VAULT]), false),
                if relayer == SYSTEM { AccountMeta::new_readonly(relayer, false) } else { AccountMeta::new(relayer, false) },
                AccountMeta::new(nulls[0], false),
                AccountMeta::new(nulls[1], false),
                AccountMeta::new_readonly(SYSTEM, false),
                AccountMeta::new_readonly(TOKEN, false),
                AccountMeta::new(target, false),
            ],
            data: hex(op["data"].as_str().unwrap()),
        }
    }

    fn submit(&mut self, ix: Instruction) -> Res {
        let payer = self.payer.insecure_clone();
        self.send(ix, &[&payer])
    }

    fn resolve(&mut self, market: u64, price: u64) -> Res {
        let hash = read::<Market>(&self.svm, &market_pda(market)).params_hash;
        let resolver = self.resolver.insecure_clone();
        self.resolve_as(&resolver, market, price, hash)
    }

    fn resolve_as(&mut self, resolver: &Keypair, market: u64, price: u64, hash: [u8; 32]) -> Res {
        let mut d = vec![IX_RESOLVE];
        d.extend(price.to_le_bytes());
        d.extend(hash);
        let accounts = vec![AccountMeta::new_readonly(resolver.pubkey(), true), AccountMeta::new(market_pda(market), false)];
        self.send(Instruction { program_id: ID, accounts, data: d }, &[resolver])
    }

    fn market_ix(&mut self, tag: u8, market: u64) -> Res {
        let ix = Instruction { program_id: ID, accounts: vec![AccountMeta::new(market_pda(market), false)], data: vec![tag] };
        self.submit(ix)
    }

    fn set_pause(&mut self, signer: &Keypair, paused: u8) -> Res {
        let accounts = vec![AccountMeta::new_readonly(signer.pubkey(), true), AccountMeta::new(pda(&[SEED_CONFIG]), false)];
        self.send(Instruction { program_id: ID, accounts, data: vec![IX_SET_PAUSE, paused] }, &[signer])
    }

    fn apply(&mut self, op: &Value) -> Res {
        let res = match op["op"].as_str().unwrap() {
            "deposit" => self.deposit(num(&op["user"]), num(&op["amount"]), &hex(op["inner"].as_str().unwrap())),
            "bet" | "spend" => self.submit(self.proof_ix(op, None)),
            "clock" => {
                self.set_clock(num(&op["ts"]) as i64);
                return Ok(Meta { cu: 0, bytes: 0, logs: vec![] });
            }
            "resolve" => self.resolve(num(&op["market"]), num(&op["price"])),
            "void" => self.market_ix(IX_VOID, num(&op["market"])),
            "finalize" => self.market_ix(IX_FINALIZE, num(&op["market"])),
            other => panic!("unknown op {other}"),
        };
        if let Ok(m) = &res {
            let kind = op.get("label").and_then(|l| l.as_str()).map(|l| l.trim_end_matches(char::is_numeric)).unwrap_or(op["op"].as_str().unwrap()).to_string();
            let e = self.stats.entry(kind).or_default();
            *e = (e.0.max(m.cu), e.1.max(m.bytes));
        }
        res
    }

    fn ops(&self) -> Vec<Value> {
        self.fx["ops"].as_array().unwrap().clone()
    }

    /// Apply every op before the one labelled `label`; return that op.
    fn run_until(&mut self, label: &str) -> Value {
        for op in self.ops() {
            if op.get("label").and_then(|l| l.as_str()) == Some(label) {
                return op;
            }
            self.step(&op);
        }
        panic!("no op labelled {label}")
    }

    /// Apply an op, asserting the error code for ops the fixture marks `expect`.
    fn step(&mut self, op: &Value) -> Option<Meta> {
        match op.get("expect") {
            Some(code) => {
                assert_eq!(self.apply(op).unwrap_err() as u64, code.as_u64().unwrap(), "{}", op["label"]);
                None
            }
            None => Some(self.apply(op).unwrap_or_else(|c| panic!("{} {} failed with {c}", op["op"], op["label"]))),
        }
    }

    fn vault_balance(&self) -> u64 {
        token_balance(&self.svm, &pda(&[SEED_VAULT]))
    }
}

fn token_balance(svm: &LiteSVM, a: &Address) -> u64 {
    u64::from_le_bytes(svm.get_account(a).unwrap().data[64..72].try_into().unwrap())
}

const _: () = assert!(std::mem::size_of::<Config>() == 264 && std::mem::size_of::<Pool>() == 2712 && std::mem::size_of::<Market>() == 192);

#[test]
fn full_run_matches_the_shadow_ledger() {
    let mut env = Env::new();
    let mut leaves = Vec::new();
    for (i, op) in env.ops().iter().enumerate() {
        let Some(m) = env.step(op) else { continue };
        for line in m.logs.iter().filter(|l| l.starts_with("Program data: ")) {
            leaves.push(line.clone());
        }
        // Both nullifiers of every proof are recorded, dummy inputs included.
        for n in op.get("nullifiers").and_then(|n| n.as_array()).into_iter().flatten() {
            let acc = env.svm.get_account(&pda(&[SEED_NULLIFIER, &hex(n.as_str().unwrap())])).unwrap();
            assert_eq!((acc.owner, acc.data), (ID, vec![DISC_NULLIFIER]), "op {i}: nullifier");
        }
        // The vault holds exactly what the JS ledger says, and covers every outstanding note.
        let vault = env.vault_balance();
        assert_eq!(vault, num(&op["vault"]), "op {i}: vault");
        assert!(vault >= num(&op["owed"]), "op {i}: vault {vault} < owed {}", op["owed"]);
        for (mi, want) in op["markets"].as_array().unwrap().iter().enumerate() {
            let m: Market = read(&env.svm, &market_pda(mi as u64));
            assert_eq!((m.total_pool, m.paid_out, m.winning_stake), (num(&want["pool"]), num(&want["paid"]), num(&want["win"])), "op {i}: market {mi}");
            // Program-side solvency: never pays a market out beyond its pool.
            assert!(m.paid_out <= m.total_pool);
        }
    }
    let f = &env.fx["final"];
    let pool: Pool = read(&env.svm, &pda(&[SEED_POOL]));
    assert_eq!(pool.next_index, num(&f["leaves"]));
    assert_eq!(leaves.len() as u64, pool.next_index, "one log line per leaf");
    assert_eq!(pool.roots[pool.root_pos as usize].to_vec(), hex(f["root"].as_str().unwrap()), "on-chain root = JS tree root");
    assert_eq!(env.vault_balance(), num(&f["vault"]), "only floor dust stays");
    assert_eq!(token_balance(&env.svm, &addr(env.fx["relayer"].as_str().unwrap())), num(&f["relayer"]));
    for (r, amount) in f["recipients"].as_object().unwrap() {
        assert_eq!(token_balance(&env.svm, &addr(r)), num(amount), "recipient {r}");
    }
    let m0: Market = read(&env.svm, &market_pda(0));
    assert_eq!(m0.state, MARKET_FINALIZED);
    for (k, (cu, bytes)) in &env.stats {
        println!("{k:>9}: {cu:>7} CU, {bytes:>4} B tx");
        assert!(*bytes <= 1232, "{k} transaction is {bytes} B");
    }
}

#[test]
fn a_note_cannot_be_spent_twice() {
    let mut env = Env::new();
    let bet = env.run_until("bet0");
    env.apply(&bet).unwrap();
    assert_eq!(env.apply(&bet).unwrap_err(), ERR_NULLIFIER_SPENT);
    // The same nullifier inside a different action is also caught: replay a withdraw.
    let mut env = Env::new();
    let w = env.run_until("withdraw");
    env.apply(&w).unwrap();
    assert_eq!(env.apply(&w).unwrap_err(), ERR_NULLIFIER_SPENT);
}

#[test]
fn proofs_are_bound_to_market_fee_relayer_and_action() {
    let mut env = Env::new();
    let bet = env.run_until("bet0");
    // Another market's account.
    assert_eq!(env.submit(env.proof_ix(&bet, Some(market_pda(1)))).unwrap_err(), ERR_PROOF);
    // A different fee in the data.
    let mut ix = env.proof_ix(&bet, None);
    let fee_at = 1 + PROOF_LEN + 5 * 32 + 8;
    ix.data[fee_at] ^= 1;
    assert_eq!(env.submit(ix).unwrap_err(), ERR_PROOF);
    // A different stake (still an allowed size).
    let mut ix = env.proof_ix(&bet, None);
    let stake_at = 1 + PROOF_LEN + 5 * 32;
    let stake = u64::from_le_bytes(ix.data[stake_at..stake_at + 8].try_into().unwrap());
    let other: Vec<u64> = env.fx["config"]["stakes"].as_array().unwrap().iter().map(num).filter(|&s| s != stake).collect();
    ix.data[stake_at..stake_at + 8].copy_from_slice(&other[0].to_le_bytes());
    assert_eq!(env.submit(ix).unwrap_err(), ERR_PROOF);
    // A stake outside the allowed sizes is refused before the proof.
    let mut ix = env.proof_ix(&bet, None);
    ix.data[stake_at..stake_at + 8].copy_from_slice(&7u64.to_le_bytes());
    assert_eq!(env.submit(ix).unwrap_err(), ERR_BAD_AMOUNT);
    // The relayer account swapped for another token account.
    let mut ix = env.proof_ix(&bet, None);
    ix.accounts[4].pubkey = Address::new_from_array([20; 32]);
    assert_eq!(env.submit(ix).unwrap_err(), ERR_PROOF);
    // A changed out-commitment (someone redirecting the bet note).
    let mut ix = env.proof_ix(&bet, None);
    ix.data[1 + PROOF_LEN + 4 * 32 - 1] ^= 1;
    assert_eq!(env.submit(ix).unwrap_err(), ERR_PROOF);
    // The untouched bet still lands.
    env.apply(&bet).unwrap();

    // A refund proof replayed as a redeem of the finalized market.
    let mut env = Env::new();
    let refund = env.run_until("refund");
    let mut ix = env.proof_ix(&refund, Some(market_pda(0)));
    ix.data[0] = IX_REDEEM;
    assert_eq!(env.submit(ix).unwrap_err(), ERR_PROOF);
    env.apply(&refund).unwrap();

    // A withdraw paid to someone else.
    let mut env = Env::new();
    let w = env.run_until("withdraw");
    assert_eq!(env.submit(env.proof_ix(&w, Some(Address::new_from_array([21; 32])))).unwrap_err(), ERR_PROOF);
    // Exit 0 and a fee above the exit are refused outright.
    let exit_at = 1 + PROOF_LEN + 4 * 32;
    let mut ix = env.proof_ix(&w, None);
    ix.data[exit_at..exit_at + 8].copy_from_slice(&0u64.to_le_bytes());
    assert_eq!(env.submit(ix).unwrap_err(), ERR_BAD_AMOUNT);
    let mut ix = env.proof_ix(&w, None);
    ix.data[exit_at + 8..exit_at + 16].copy_from_slice(&u64::MAX.to_le_bytes());
    assert_eq!(env.submit(ix).unwrap_err(), ERR_FEE);
    let mut ix = env.proof_ix(&w, None);
    ix.data[exit_at + 16 + 31] = 1; // mint_inner must be 0 for a withdraw
    assert_eq!(env.submit(ix).unwrap_err(), ERR_BAD_DATA);
    env.apply(&w).unwrap();
}

#[test]
fn bets_close_at_close_time() {
    let mut env = Env::new();
    let bet = env.run_until("bet0");
    let close = num(&env.fx["markets"][0]["closeTs"]) as i64;
    env.set_clock(close);
    assert_eq!(env.apply(&bet).unwrap_err(), ERR_TOO_LATE);
    env.set_clock(close - 1);
    env.apply(&bet).unwrap();
}

#[test]
fn roots_expire_after_64_newer_roots() {
    let fresh = |extra: u64| {
        let mut env = Env::new();
        let bet = env.run_until("bet0");
        for i in 0..extra {
            let mut inner = [0u8; 32];
            inner[24..].copy_from_slice(&(1_000 + i).to_be_bytes());
            env.deposit(0, num(&env.fx["config"]["denominations"][0]), &inner).unwrap();
        }
        env.apply(&bet)
    };
    assert!(fresh(63).is_ok(), "a root 63 deposits old is still accepted");
    assert_eq!(fresh(64).unwrap_err(), ERR_UNKNOWN_ROOT);
}

#[test]
fn prefunding_a_nullifier_address_blocks_nothing() {
    let mut env = Env::new();
    let bet = env.run_until("bet0");
    let null0 = pda(&[SEED_NULLIFIER, &hex(bet["nullifiers"][0].as_str().unwrap())]);
    let mut d = vec![2, 0, 0, 0];
    // More than a bare account's rent, less than the nullifier's: the program tops it up.
    d.extend(893_000u64.to_le_bytes());
    let transfer = Instruction { program_id: SYSTEM, accounts: vec![AccountMeta::new(env.payer.pubkey(), true), AccountMeta::new(null0, false)], data: d };
    let payer = env.payer.insecure_clone();
    env.send(transfer, &[&payer]).unwrap();
    assert_eq!(env.svm.get_account(&null0).unwrap().owner, SYSTEM);
    env.apply(&bet).unwrap();
    let acc = env.svm.get_account(&null0).unwrap();
    assert_eq!((acc.owner, acc.data.clone()), (ID, vec![DISC_NULLIFIER]));
}

#[test]
fn resolution_rules() {
    let mut env = Env::new();
    let reg = env.run_until("register0");
    // Undo the resolution the fixture already applied: use a fresh run that stops before it.
    let mut env2 = Env::new();
    for op in env2.ops() {
        if op["op"] == "resolve" {
            break;
        }
        env2.step(&op);
    }
    let deadline = num(&env2.fx["markets"][0]["deadlineTs"]) as i64;
    // Register before the market resolves.
    assert_eq!(env2.apply(&reg).unwrap_err(), ERR_MARKET_STATE);
    let hash = read::<Market>(&env2.svm, &market_pda(0)).params_hash;
    let resolver = env2.resolver.insecure_clone();
    env2.set_clock(deadline - 1);
    assert_eq!(env2.resolve_as(&resolver, 0, 1, hash).unwrap_err(), ERR_TOO_EARLY);
    env2.set_clock(deadline);
    let stranger = env2.guardian.insecure_clone();
    assert_eq!(env2.resolve_as(&stranger, 0, 1, hash).unwrap_err(), ERR_UNAUTHORIZED);
    let mut wrong = hash;
    wrong[0] ^= 1;
    assert_eq!(env2.resolve_as(&resolver, 0, 1, wrong).unwrap_err(), ERR_PARAMS);
    // The stored hash is sha256 of the market's terms and its resolver.
    use sha2::Digest;
    let m: Market = read(&env2.svm, &market_pda(0));
    let terms = params_bytes(&m.coingecko_id, m.comparator, m.strike, m.close_ts, m.deadline_ts, &resolver.pubkey().to_bytes());
    assert_eq!(sha2::Sha256::digest(terms).as_slice(), &hash);
    // Finalize, redeem and refund need later states.
    assert_eq!(env2.market_ix(IX_FINALIZE, 0).unwrap_err(), ERR_MARKET_STATE);
    assert_eq!(env2.market_ix(IX_VOID, 0).unwrap_err(), ERR_MARKET_STATE);
    // A price exactly at the strike: "at least" says yes, "below" says no.
    for (mi, want) in [(0u64, 1u8), (2, 0)] {
        let strike = read::<Market>(&env2.svm, &market_pda(mi)).strike;
        env2.resolve(mi, strike).unwrap();
        assert_eq!(read::<Market>(&env2.svm, &market_pda(mi)).outcome, want, "market {mi}");
    }
    // A resolved market cannot be resolved again.
    assert_eq!(env2.resolve(0, 0).unwrap_err(), ERR_MARKET_STATE);

    // Registration closes at claim_end; finalize waits for it.
    let claim_end = read::<Market>(&env.svm, &market_pda(0)).claim_end;
    // No winner registered yet: nothing to finalize.
    assert_eq!(env.market_ix(IX_FINALIZE, 0).unwrap_err(), ERR_MARKET_STATE);
    env.set_clock(claim_end);
    assert_eq!(env.apply(&reg).unwrap_err(), ERR_TOO_LATE);
    env.set_clock(claim_end - 1);
    env.apply(&reg).unwrap();
    assert_eq!(env.market_ix(IX_FINALIZE, 0).unwrap_err(), ERR_TOO_EARLY);
    // A resolved market with a registered winner cannot be voided.
    env.set_clock(claim_end + 10 * 86_400);
    assert_eq!(env.market_ix(IX_VOID, 0).unwrap_err(), ERR_MARKET_STATE);
    env.market_ix(IX_FINALIZE, 0).unwrap();
}

#[test]
fn redeem_and_refund_need_their_states() {
    // Every op before the first redeem except finalize; before the first refund
    // except void. Neither skipped op touches the tree, so the proofs' roots hold.
    for (label, skip) in [("redeem", "finalize"), ("refund", "void")] {
        let mut env = Env::new();
        for op in env.ops() {
            if op["label"] == label {
                assert_eq!(env.apply(&op).unwrap_err(), ERR_MARKET_STATE, "{label} before {skip}");
                break;
            }
            if op["op"] != skip {
                env.step(&op);
            }
        }
    }
    // Market 1 was never resolved: void only after deadline + grace.
    let mut env = Env::new();
    let deadline = num(&env.fx["markets"][1]["deadlineTs"]) as i64;
    let grace = num(&env.fx["config"]["voidGrace"]) as i64;
    env.set_clock(deadline + grace - 1);
    assert_eq!(env.market_ix(IX_VOID, 1).unwrap_err(), ERR_MARKET_STATE);
    env.set_clock(deadline + grace);
    env.market_ix(IX_VOID, 1).unwrap();
}

#[test]
fn pause_stops_money_paths_and_only_admin_unpauses() {
    let mut env = Env::new();
    let bet = env.run_until("bet0");
    let (guardian, admin) = (env.guardian.insecure_clone(), env.admin.insecure_clone());
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    assert_eq!(env.set_pause(&stranger, 1).unwrap_err(), ERR_UNAUTHORIZED);
    env.set_pause(&guardian, 1).unwrap();
    assert_eq!(env.apply(&bet).unwrap_err(), ERR_PAUSED);
    assert_eq!(env.deposit(0, num(&env.fx["config"]["denominations"][0]), &[1u8; 32]).unwrap_err(), ERR_PAUSED);
    assert_eq!(env.set_pause(&guardian, 0).unwrap_err(), ERR_UNAUTHORIZED);
    env.set_pause(&admin, 0).unwrap();
    env.apply(&bet).unwrap();
}

#[test]
fn deposits_take_fixed_sizes_into_the_vault_only() {
    let mut env = Env::new();
    assert_eq!(env.deposit(0, 12_345, &[0u8; 32]).unwrap_err(), ERR_BAD_AMOUNT);
    // inner >= p is not a field element.
    assert_eq!(env.deposit(0, num(&env.fx["config"]["denominations"][0]), &[0xff; 32]).unwrap_err(), ERR_POSEIDON);
    // Paying into some other token account instead of the vault.
    let mut ix = env.deposit_ix(0, num(&env.fx["config"]["denominations"][0]), &[0u8; 32]);
    ix.accounts[4].pubkey = Address::new_from_array([20; 32]);
    assert_eq!(env.submit_as_user(ix, 0).unwrap_err(), ERR_BAD_ACCOUNT);
}

#[test]
fn payout_is_floor_in_u128() {
    assert_eq!(payout(5_000_000, 35_000_000, 15_000_000), Some(11_666_666));
    assert_eq!(payout(10_000_000, 35_000_000, 15_000_000), Some(23_333_333));
    // exit x pool overflows u64 but not u128.
    assert_eq!(payout(u64::MAX, u64::MAX, u64::MAX), Some(u64::MAX));
    assert_eq!(payout(1, 1, 0), None);
    assert_eq!(payout(u64::MAX, u64::MAX, 1), None);
}

impl Env {
    fn submit_as_user(&mut self, ix: Instruction, u: usize) -> Res {
        let user = self.users[u].insecure_clone();
        self.send(ix, &[&user])
    }
}

#[test]
fn fee_and_account_rules() {
    let mut env = Env::new();
    let bet = env.run_until("bet0");
    // The vault slot must hold the pool's vault.
    let mut ix = env.proof_ix(&bet, None);
    ix.accounts[3].pubkey = Address::new_from_array([20; 32]);
    assert_eq!(env.submit(ix).unwrap_err(), ERR_BAD_ACCOUNT);
    // A fee above max_fee is refused before the proof.
    let max_fee = num(&env.fx["config"]["maxFee"]);
    let mut ix = env.proof_ix(&bet, None);
    let fee_at = 1 + PROOF_LEN + 5 * 32 + 8;
    ix.data[fee_at..fee_at + 8].copy_from_slice(&(max_fee + 1).to_le_bytes());
    assert_eq!(env.submit(ix).unwrap_err(), ERR_FEE);

    // A fee with nowhere to go: register0 pays 10,000, so the zero relayer is refused.
    let mut env = Env::new();
    let reg = env.run_until("register0");
    let mut ix = env.proof_ix(&reg, None);
    ix.accounts[4] = AccountMeta::new_readonly(SYSTEM, false);
    assert_eq!(env.submit(ix).unwrap_err(), ERR_FEE);
    env.step(&reg);
}

#[test]
fn a_nullifier_must_be_its_pda() {
    // A signer keypair in the nullifier slot would record the spend at a random
    // address and leave the note spendable again.
    let mut env = Env::new();
    let bet = env.run_until("bet0");
    let fake = Keypair::new();
    let mut ix = env.proof_ix(&bet, None);
    ix.accounts[5] = AccountMeta::new(fake.pubkey(), true);
    let payer = env.payer.insecure_clone();
    assert_eq!(env.send(ix, &[&payer, &fake]).unwrap_err(), ERR_BAD_ACCOUNT);
    env.step(&bet);
}

#[test]
fn only_the_admin_opens_markets_with_sane_times() {
    let mut env = Env::new();
    let m = env.fx["markets"][0].clone();
    let real_admin = env.admin.insecure_clone();
    env.admin = Keypair::new();
    env.svm.airdrop(&env.admin.pubkey(), 1_000_000_000).unwrap();
    assert_eq!(env.open_market(&m).unwrap_err(), ERR_UNAUTHORIZED);
    env.admin = real_admin;
    let mut late = m.clone();
    late["closeTs"] = Value::from(num(&m["deadlineTs"]) + 1);
    assert_eq!(env.open_market(&late).unwrap_err(), ERR_BAD_DATA);
    env.open_market(&m).unwrap();
}

#[test]
fn a_market_nobody_won_voids_instead_of_finalizing() {
    let mut env = Env::new();
    env.run_until("register0");
    let claim_end = read::<Market>(&env.svm, &market_pda(2)).claim_end;
    env.set_clock(claim_end - 1);
    assert_eq!(env.market_ix(IX_VOID, 2).unwrap_err(), ERR_MARKET_STATE);
    env.set_clock(claim_end);
    assert_eq!(env.market_ix(IX_FINALIZE, 2).unwrap_err(), ERR_MARKET_STATE);
    env.market_ix(IX_VOID, 2).unwrap();
    assert_eq!(read::<Market>(&env.svm, &market_pda(2)).state, MARKET_VOID);
}
