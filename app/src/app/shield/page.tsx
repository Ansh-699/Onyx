"use client";

// Onyx v2: private betting. Every bet, claim and withdrawal is a zero-knowledge
// proof made in this tab and sent through the relayer, so the chain never sees
// which wallet bet which side. The page holds the only key; it comes from a
// wallet signature and is never sent anywhere.

import { useEffect, useMemo, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Buffer } from "buffer";
import { blinding, inner, KEY_MESSAGE, keysFromSignature, type Keys } from "@onyx/shield/note";
import { depositIx, nullifierPda, poolPda } from "@onyx/shield/program";
import { ownedNullifier, scanWallet, type OwnedNote } from "@onyx/shield/wallet";
import type { MarketJson } from "@/lib/shieldServer";
import type { ProveJob, ProveKind, ProveResult } from "./prove.worker";
import { WalletButton } from "@/components/WalletButton";
import { toast } from "@/components/Toaster";
import { sendViaWallet } from "@/lib/tx";
import { friendlyError } from "@/lib/errors";
import styles from "./shield.module.css";

type State = {
  leaves: string[];
  nullifiers: string[];
  markets: MarketJson[];
  prices: Record<string, { usd: number; last_updated_at?: number }>;
  config: { paused: boolean; usdcMint: string; denominations: string[]; stakes: string[]; maxFee: string };
  relay: { fee: string; withdrawFee: string; token: string };
  now: number;
};

const usdc = (v: bigint) => (Number(v) / 1e6).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usd = (v: number) => (v >= 1 ? `$${v.toLocaleString(undefined, { maximumFractionDigits: 2 })}` : `$${v.toPrecision(3)}`);
const when = (ts: number) => new Date(ts * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const COIN_NAMES: Record<string, string> = { solana: "SOL", bitcoin: "BTC", ethereum: "ETH", bonk: "BONK", "jupiter-exchange-solana": "JUP" };
const coin = (id: string) => COIN_NAMES[id] ?? id;
const question = (m: MarketJson) => `Will ${coin(m.coingeckoId)} be ${m.comparator === 0 ? "at or above" : "below"} ${usd(Number(m.strike) / 1e9)} on ${when(m.deadlineTs)}?`;

// ---------- the proving worker ----------
let worker: Worker | undefined;
let jobId = 0;
const pending = new Map<number, (r: ProveResult) => void>();
function prove(kind: ProveKind, leaves: bigint[], args: Record<string, unknown>): Promise<{ data: string; ms: number }> {
  worker ??= (() => {
    const w = new Worker(new URL("./prove.worker.ts", import.meta.url), { type: "module" });
    w.addEventListener("message", (e: MessageEvent<ProveResult>) => {
      pending.get(e.data.id)?.(e.data);
      pending.delete(e.data.id);
    });
    return w;
  })();
  const id = ++jobId;
  return new Promise((resolve, reject) => {
    pending.set(id, (r) => (r.ok ? resolve(r) : reject(new Error(r.error))));
    worker!.postMessage({ id, kind, leaves, args } satisfies ProveJob);
  });
}

async function relay(body: Record<string, string>): Promise<string> {
  const res = await fetch("/api/shield/relay", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const out = (await res.json()) as { ok: boolean; signature?: string; error?: string };
  if (!out.ok) throw new Error(out.error ?? `relayer answered ${res.status}`);
  return out.signature!;
}

// The next unused note counter: the scan finds every note with an amount, but
// a zero change note is invisible to it, so the high-water mark is kept too.
const counterKey = (wallet: string) => `onyx-shield-counter:${wallet}`;
function takeCounters(wallet: string, scanned: number, n: number): number {
  const start = Math.max(scanned, Number(localStorage.getItem(counterKey(wallet)) ?? 0));
  localStorage.setItem(counterKey(wallet), String(start + n));
  return start;
}

export default function ShieldPage() {
  const { connection } = useConnection();
  const { publicKey, signMessage, signTransaction } = useWallet();
  const qc = useQueryClient();
  const [keys, setKeys] = useState<Keys | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [recipient, setRecipient] = useState("");
  const [picks, setPicks] = useState<Record<string, { side: 0 | 1; stake: string }>>({});
  const tried = useRef(new Set<string>());

  const { data: state, error } = useQuery({
    queryKey: ["shield-state"],
    queryFn: async () => {
      const res = await fetch("/api/shield/state");
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      return body as State;
    },
    refetchInterval: 5_000,
  });

  // Forget the key when the wallet changes.
  useEffect(() => setKeys(null), [publicKey]);

  const leaves = useMemo(() => state?.leaves.map(BigInt) ?? [], [state?.leaves]);
  const fees = useMemo(() => (state ? [0n, BigInt(state.relay.fee), BigInt(state.relay.withdrawFee)] : []), [state]);
  const scan = useMemo(() => {
    if (!keys || !state) return null;
    const { notes, next } = scanWallet(keys, leaves, {
      denominations: state.config.denominations.map(BigInt),
      stakes: state.config.stakes.map(BigInt),
      fees,
      markets: state.markets.map((m) => ({ index: BigInt(m.index), state: m.state, totalPool: BigInt(m.totalPool), winningStake: BigInt(m.winningStake) })),
    });
    const spent = new Set(state.nullifiers);
    return { next, notes: notes.filter((n) => n.amount > 0n && !spent.has(nullifierPda(ownedNullifier(keys, n)).toBase58())) };
  }, [keys, state, leaves, fees]);

  const cash = scan?.notes.filter((n) => n.kind === "usdc") ?? [];
  const balance = cash.reduce((a, n) => a + n.amount, 0n);
  const marketOf = (i: bigint) => state?.markets.find((m) => m.index === i.toString());
  const betsOn = (m: MarketJson) => scan?.notes.filter((n) => n.kind === "bet" && n.market.toString() === m.index) ?? [];
  const winsOn = (m: MarketJson) => scan?.notes.filter((n) => n.kind === "win" && n.market.toString() === m.index) ?? [];

  async function unlock() {
    if (!signMessage) return toast("error", "This wallet cannot sign messages");
    try {
      setKeys(await keysFromSignature(await signMessage(new TextEncoder().encode(KEY_MESSAGE))));
    } catch (e) {
      toast("error", "Not unlocked", friendlyError(e));
    }
  }

  /** Prove `kind` in the worker and send it through the relayer. A new note
   *  takes counter c and the change note c + 1; a withdraw only has change. */
  async function act(label: string, kind: ProveKind, input: OwnedNote, extra: Record<string, unknown>, target: Record<string, string>) {
    if (!keys || !state || !publicKey || busy) return;
    setBusy(label);
    try {
      const mints = kind !== "withdraw";
      const c = takeCounters(publicKey.toBase58(), scan?.next ?? 0, mints ? 2 : 1);
      const args = {
        inputs: [{ keys, note: input }],
        keys,
        pool: poolPda().toBytes(),
        relayer: new PublicKey(state.relay.token).toBytes(),
        changeBlinding: blinding(keys, mints ? c + 1 : c),
        ...(kind === "bet" ? { betBlinding: blinding(keys, c) } : mints ? { mintBlinding: blinding(keys, c) } : {}),
        ...extra,
      };
      const { data, ms } = await prove(kind, leaves, args);
      const sig = await relay({ data, ...target });
      toast("success", label, `Proved in ${(ms / 1000).toFixed(1)} s · ${sig.slice(0, 12)}…`);
      await qc.invalidateQueries({ queryKey: ["shield-state"] });
    } catch (e) {
      toast("error", `${label} failed`, e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function deposit(amount: bigint) {
    if (!keys || !state || !publicKey || !signTransaction || busy) return;
    setBusy("Deposit");
    try {
      const c = takeCounters(publicKey.toBase58(), scan?.next ?? 0, 1);
      const mint = new PublicKey(state.config.usdcMint);
      const ix = depositIx(publicKey, getAssociatedTokenAddressSync(mint, publicKey), amount, inner(keys.pk, blinding(keys, c)));
      const sig = await sendViaWallet(connection, new Transaction().add(ix), publicKey, signTransaction);
      toast("success", `Deposited ${usdc(amount)} USDC`, sig.slice(0, 12) + "…");
      await qc.invalidateQueries({ queryKey: ["shield-state"] });
    } catch (e) {
      toast("error", "Deposit failed", friendlyError(e));
    } finally {
      setBusy(null);
    }
  }

  function bet(m: MarketJson) {
    const pick = picks[m.index] ?? { side: 1, stake: state!.config.stakes[0] };
    const stake = BigInt(pick.stake);
    const fee = BigInt(state!.relay.fee);
    // One note pays: the smallest that covers stake and fee.
    const note = cash.filter((n) => n.amount >= stake + fee).sort((a, b) => (a.amount < b.amount ? -1 : 1))[0];
    if (!note) return toast("error", "Not enough shielded USDC", `A bet of ${usdc(stake)} needs one note of at least ${usdc(stake + fee)}. Deposit first.`);
    void act("Sealed bet", "bet", note, { market: BigInt(m.index), side: pick.side, stake, fee }, { market: m.index });
  }

  function withdraw(note: OwnedNote) {
    let owner: PublicKey;
    try {
      owner = new PublicKey(recipient.trim());
    } catch {
      return toast("error", "Enter the address to withdraw to", "Any Solana wallet address. A fresh one keeps it unlinked from this wallet.");
    }
    const mint = new PublicKey(state!.config.usdcMint);
    const fee = BigInt(state!.relay.withdrawFee);
    if (note.amount <= fee) return toast("error", "Note too small", `Withdrawing costs a ${usdc(fee)} USDC relayer fee.`);
    void act("Withdrawal", "withdraw", note, { exitAmount: note.amount, fee, recipient: getAssociatedTokenAddressSync(mint, owner, true).toBytes() }, { recipientOwner: owner.toBase58() });
  }

  const claim = (kind: "register" | "redeem" | "refund", n: OwnedNote, m: MarketJson) =>
    act(
      { register: "Win registered", redeem: "Winnings collected", refund: "Refunded" }[kind],
      kind,
      n,
      { exitAmount: n.amount, fee: BigInt(state!.relay.fee), market: BigInt(m.index), ...(kind === "register" ? { outcome: m.outcome } : {}), ...(kind === "refund" && n.kind === "bet" ? { side: n.side } : {}) },
      { market: m.index },
    );

  // Register winning bets on their own while the claim window is open.
  useEffect(() => {
    if (!state || !scan || busy) return;
    for (const n of scan.notes) {
      if (n.kind !== "bet" || tried.current.has(n.commitment.toString())) continue;
      const m = marketOf(n.market);
      if (m?.state === "resolved" && n.side === m.outcome && state.now < m.claimEnd) {
        tried.current.add(n.commitment.toString());
        void claim("register", n, m);
        return;
      }
    }
  });

  return (
    <main className={styles.page}>
      <h1>Private betting</h1>
      <p className={`muted ${styles.lede}`}>
        Bet on token prices without showing your side. Each bet is a proof made in this tab; the chain records that a bet happened and the pool grew, never
        who placed it or which way.
      </p>

      {!publicKey ? (
        <section className={`card ${styles.gate}`}>
          <p>Connect a wallet to deposit and bet.</p>
          <WalletButton />
        </section>
      ) : !keys ? (
        <section className={`card ${styles.gate}`}>
          <p>
            Unlock your private key by signing a message. It is derived in this tab, stays in memory, and is never sent anywhere. The same wallet always gets
            the same key, so your notes come back on any device.
          </p>
          <button type="button" className="button" onClick={unlock}>
            Sign to unlock
          </button>
        </section>
      ) : null}

      {error && <p className={styles.problem}>{error instanceof Error ? error.message : "Pool unavailable"}</p>}
      {state?.config.paused && <p className={styles.problem}>The pool is paused. Deposits, bets and claims are stopped; nothing is lost.</p>}

      {keys && state && (
        <section className={styles.wallet}>
          <div>
            <span className={styles.figure}>{usdc(balance)}</span> <span className="muted">shielded USDC</span>
            {busy && <span className={styles.busy}>{busy}: proving in this tab…</span>}
          </div>
          <div className={styles.deposit}>
            <span className="muted">Deposit</span>
            {state.config.denominations.map((d) => (
              <button key={d} type="button" className="button" data-variant="ghost" disabled={!!busy} onClick={() => deposit(BigInt(d))}>
                {usdc(BigInt(d))} USDC
              </button>
            ))}
          </div>
          <p className={`faint ${styles.note}`}>Deposits are public: anyone can see this wallet put that amount in. Fixed sizes keep yours looking like everyone else&apos;s.</p>
        </section>
      )}

      <section>
        <div className={styles.heading}>
          <h2>Markets</h2>
          <a className="faint" href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer">
            Data by CoinGecko API
          </a>
        </div>
        {state && state.markets.length === 0 && <p className="muted">No markets yet.</p>}
        <div className={styles.markets}>
          {state?.markets.map((m) => {
            const spot = state.prices[m.coingeckoId]?.usd;
            const open = m.state === "open" && state.now < m.closeTs;
            const pick = picks[m.index] ?? { side: 1 as const, stake: state.config.stakes[0] };
            const mine = betsOn(m);
            const wins = winsOn(m);
            return (
              <article key={m.index} className={`card ${styles.market}`}>
                <h3>{question(m)}</h3>
                <dl className={styles.facts}>
                  <div>
                    <dt>Now</dt>
                    <dd>{spot ? usd(spot) : "unavailable"}</dd>
                  </div>
                  <div>
                    <dt>Pool</dt>
                    <dd>{usdc(BigInt(m.totalPool))} USDC</dd>
                  </div>
                  <div>
                    <dt>{m.state === "open" ? (open ? "Bets close" : "Resolves") : "Result"}</dt>
                    <dd>
                      {m.state === "open"
                        ? when(open ? m.closeTs : m.deadlineTs)
                        : m.state === "void"
                          ? "Void, stakes refunded"
                          : `${m.outcome ? "Yes" : "No"} at ${usd(Number(m.resolvedPrice) / 1e9)}`}
                    </dd>
                  </div>
                </dl>
                <p className={`faint ${styles.note}`}>Sealed: the pool total is public, how it splits between Yes and No is not.</p>

                {keys && open && (
                  <div className={styles.betRow}>
                    <div role="radiogroup" aria-label="Side" className={styles.sides}>
                      {([1, 0] as const).map((side) => (
                        <button
                          key={side}
                          type="button"
                          role="radio"
                          aria-checked={pick.side === side}
                          data-side={side}
                          className={styles.side}
                          onClick={() => setPicks({ ...picks, [m.index]: { ...pick, side } })}
                        >
                          {side ? "Yes" : "No"}
                        </button>
                      ))}
                    </div>
                    <select aria-label="Stake" value={pick.stake} onChange={(e) => setPicks({ ...picks, [m.index]: { ...pick, stake: e.target.value } })}>
                      {state.config.stakes.map((s) => (
                        <option key={s} value={s}>
                          {usdc(BigInt(s))} USDC
                        </option>
                      ))}
                    </select>
                    <button type="button" className="button" disabled={!!busy || state.config.paused} onClick={() => bet(m)}>
                      Place sealed bet
                    </button>
                    <span className="faint">+ {usdc(BigInt(state.relay.fee))} relayer fee</span>
                  </div>
                )}

                {mine.length + wins.length > 0 && (
                  <ul className={styles.mine}>
                    {mine.map((n) => (
                      <li key={n.index}>
                        <span>
                          Your bet: {usdc(n.amount)} on {n.kind === "bet" && n.side ? "Yes" : "No"} <span className="faint">(only you see this)</span>
                        </span>
                        {m.state === "void" && (
                          <button type="button" className="button" data-variant="ghost" disabled={!!busy} onClick={() => claim("refund", n, m)}>
                            Refund
                          </button>
                        )}
                        {m.state === "resolved" && n.kind === "bet" && n.side === m.outcome && state.now < m.claimEnd && <span className={styles.win}>Won, registering</span>}
                      </li>
                    ))}
                    {wins.map((n) => (
                      <li key={n.index}>
                        <span>Winning bet of {usdc(n.amount)} registered</span>
                        {m.state === "finalized" ? (
                          <button type="button" className="button" disabled={!!busy} onClick={() => claim("redeem", n, m)}>
                            Collect winnings
                          </button>
                        ) : (
                          <span className="faint">Payout opens {when(m.claimEnd)}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </article>
            );
          })}
        </div>
      </section>

      {keys && cash.length > 0 && (
        <section>
          <h2>Withdraw</h2>
          <label className={styles.field}>
            <span className="muted">To wallet</span>
            <input value={recipient} onChange={(e) => setRecipient(e.target.value)} placeholder="Any Solana address" spellCheck={false} autoComplete="off" />
          </label>
          <ul className={styles.mine}>
            {cash.map((n) => (
              <li key={n.index}>
                <span>{usdc(n.amount)} USDC note</span>
                <button type="button" className="button" data-variant="ghost" disabled={!!busy} onClick={() => withdraw(n)}>
                  Withdraw {usdc(n.amount - BigInt(state!.relay.withdrawFee))}
                </button>
              </li>
            ))}
          </ul>
          <p className={`faint ${styles.note}`}>
            A withdrawal is sent by the relayer, not by you, and pays the whole note minus a {usdc(BigInt(state!.relay.withdrawFee))} USDC fee that covers the
            new account. Withdrawing an amount nobody else deposited, or right after your own deposit, can still give you away.
          </p>
        </section>
      )}

      <section className={styles.privacy}>
        <h2>What stays private</h2>
        <ul>
          <li>Hidden: which deposit paid for which bet, every bet&apos;s side, who registered a win, and where winnings went.</li>
          <li>Public: that a wallet deposited, the fixed amount, each market&apos;s total pool, and the amount of each withdrawal.</li>
          <li>Trusted: the resolver key posts the CoinGecko price at the deadline, and the relayer can refuse to send (it can never take funds or see your key).</li>
        </ul>
      </section>
    </main>
  );
}
