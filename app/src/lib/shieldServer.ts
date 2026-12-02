// Server side of the /shield page: one cached view of the pool's public state,
// and the relayer that pays SOL for proof transactions. The relayer only ever
// sees proof bytes and a destination; secrets never leave the browser.
import { Connection } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { planFromEnv, spotPrices } from "@onyx/shield/coingecko";
import { configPda, decodeConfig, decodeMarket, SHIELD_PROGRAM_ID, type Config, type MarketState } from "@onyx/shield/program";
import { fetchNullifiers, syncLeaves } from "@onyx/shield/relay";
import { loadServerKeypair } from "@/lib/serverKeypair";

export const shieldConn = () => new Connection(process.env.SHIELD_RPC ?? process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com", "confirmed");

/** Relayer fees in USDC base units. A withdraw also pays rent for the destination token account. */
export const RELAY_FEE = BigInt(process.env.SHIELD_RELAY_FEE ?? 10_000);
export const RELAY_WITHDRAW_FEE = BigInt(process.env.SHIELD_RELAY_WITHDRAW_FEE ?? 200_000);

export async function shieldConfig(conn = shieldConn()): Promise<Config> {
  const info = await conn.getAccountInfo(configPda());
  if (!info) throw new Error("shield pool not initialized");
  return decodeConfig(info.data);
}

export function relayer(cfg: Config) {
  const payer = loadServerKeypair();
  return { payer, token: getAssociatedTokenAddressSync(cfg.usdcMint, payer.publicKey) };
}

const json = (m: MarketState) => ({
  index: m.index.toString(),
  state: m.state,
  outcome: m.outcome,
  comparator: m.comparator,
  coingeckoId: m.coingeckoId,
  strike: m.strike.toString(),
  closeTs: Number(m.closeTs),
  deadlineTs: Number(m.deadlineTs),
  totalPool: m.totalPool.toString(),
  winningStake: m.winningStake.toString(),
  resolvedPrice: m.resolvedPrice.toString(),
  claimEnd: Number(m.claimEnd),
});
export type MarketJson = ReturnType<typeof json>;

// ponytail: per-process cache; one `next start` instance. A shared store if it scales out.
let index: { leaves: bigint[]; newest?: string } = { leaves: [] };
let snapshot: { at: number; body: unknown } | undefined;
let prices: { at: number; body: Record<string, { usd: number; last_updated_at?: number }> } = { at: 0, body: {} };
let inflight: Promise<unknown> | undefined;

/** Everything public the page needs, refreshed at most every 3 s. */
export async function shieldState(): Promise<unknown> {
  if (snapshot && Date.now() - snapshot.at < 3_000) return snapshot.body;
  inflight ??= (async () => {
    const conn = shieldConn();
    const cfg = await shieldConfig(conn);
    const [next, nullifiers, marketAccounts] = await Promise.all([
      syncLeaves(conn, index),
      fetchNullifiers(conn),
      conn.getProgramAccounts(SHIELD_PROGRAM_ID, { filters: [{ dataSize: 192 }] }),
    ]);
    index = next;
    const markets = marketAccounts.map((a) => decodeMarket(a.account.data)).sort((a, b) => Number(a.index - b.index));
    if (Date.now() - prices.at > 60_000 && markets.length > 0) {
      const ids = [...new Set(markets.map((m) => m.coingeckoId))];
      prices = { at: Date.now(), body: await spotPrices(planFromEnv(process.env), ids).catch(() => prices.body) };
    }
    const body = {
      leaves: index.leaves.map((l) => l.toString()),
      nullifiers,
      markets: markets.map(json),
      prices: prices.body,
      config: {
        paused: cfg.paused,
        usdcMint: cfg.usdcMint.toBase58(),
        denominations: cfg.denominations.map(String),
        stakes: cfg.stakes.map(String),
        maxFee: cfg.maxFee.toString(),
      },
      relay: { fee: RELAY_FEE.toString(), withdrawFee: RELAY_WITHDRAW_FEE.toString(), token: relayer(cfg).token.toBase58() },
      now: Math.floor(Date.now() / 1000),
    };
    snapshot = { at: Date.now(), body };
    return body;
  })().finally(() => (inflight = undefined));
  return inflight;
}
