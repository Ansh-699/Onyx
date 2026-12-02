// CoinGecko prices for token-price markets, same key handling as the Equinox
// index service (services/index/src/coingecko.ts there):
//   public  https://api.coingecko.com/api/v3/      no key
//   demo    https://api.coingecko.com/api/v3/      header x-cg-demo-api-key
//   pro     https://pro-api.coingecko.com/api/v3/  header x-cg-pro-api-key
// COINGECKO_API_KEY alone means a demo key; COINGECKO_PLAN=pro selects the paid API.
// The key only travels in its header; it is never logged or put in a URL.

export type Plan = { plan: "public" | "demo" | "pro"; base: string; headers: Record<string, string> };

const PUBLIC_BASE = "https://api.coingecko.com/api/v3/";
const PRO_BASE = "https://pro-api.coingecko.com/api/v3/";

export function planFromEnv(env: Record<string, string | undefined>): Plan {
  const key = env.COINGECKO_API_KEY?.trim();
  const plan = env.COINGECKO_PLAN?.trim() || (key ? "demo" : "public");
  if (plan === "public") return { plan, base: PUBLIC_BASE, headers: {} };
  if (plan !== "demo" && plan !== "pro") throw new Error(`COINGECKO_PLAN must be public, demo or pro, not ${plan}`);
  if (!key) throw new Error(`COINGECKO_PLAN=${plan} needs COINGECKO_API_KEY`);
  return plan === "demo"
    ? { plan, base: PUBLIC_BASE, headers: { "x-cg-demo-api-key": key } }
    : { plan, base: PRO_BASE, headers: { "x-cg-pro-api-key": key } };
}

/** GET with up to 3 retries on 429 and 5xx (the keyless API allows ~5 calls a minute). */
async function get(plan: Plan, path: string, query: Record<string, string>, fetchImpl = globalThis.fetch): Promise<unknown> {
  const url = new URL(path, plan.base);
  url.search = new URLSearchParams(query).toString();
  for (let attempt = 0; ; attempt++) {
    const res = await fetchImpl(url, { headers: { accept: "application/json", ...plan.headers }, signal: AbortSignal.timeout(15_000) });
    if (res.ok) return res.json();
    if ((res.status !== 429 && res.status < 500) || attempt >= 3) throw new Error(`CoinGecko ${path}: HTTP ${res.status}`);
    const after = Number(res.headers.get("retry-after"));
    await new Promise((r) => setTimeout(r, after > 0 ? after * 1000 : 15_000 * 2 ** attempt));
  }
}

/** USD x 1e9 as an integer, from a JS number price (exact to 9 decimals). */
export function toNanoUsd(price: number): bigint {
  if (!Number.isFinite(price) || price < 0) throw new Error(`bad price ${price}`);
  const [whole, frac = ""] = price.toFixed(9).split(".");
  return BigInt(whole) * 1_000_000_000n + BigInt(frac.padEnd(9, "0"));
}

export const fromNanoUsd = (v: bigint): number => Number(v) / 1e9;

/**
 * The last price at or before `deadline` (unix seconds), from
 * /coins/{id}/market_chart/range over the two hours before it. Measured on the
 * keyless API (Dec 3 2026): a 2 h window within the last day returns 5-minute
 * points (last one 1 s before the deadline); one 5 days back returns hourly
 * points; a 1-day window returns hourly points even when it ends now.
 */
export async function priceAt(plan: Plan, id: string, deadline: number, fetchImpl = globalThis.fetch): Promise<{ price: number; ts: number; nanoUsd: bigint }> {
  const body = (await get(plan, `coins/${encodeURIComponent(id)}/market_chart/range`, { vs_currency: "usd", from: String(deadline - 7_200), to: String(deadline) }, fetchImpl)) as { prices?: [number, number][] };
  const points = (body.prices ?? []).filter(([ms]) => ms <= deadline * 1000);
  if (points.length === 0) throw new Error(`CoinGecko has no ${id} price in the two hours before ${deadline}`);
  const [ms, price] = points.reduce((a, b) => (b[0] > a[0] ? b : a));
  return { price, ts: Math.floor(ms / 1000), nanoUsd: toNanoUsd(price) };
}

/** Current USD prices with last-updated time, one batched /simple/price call. */
export async function spotPrices(plan: Plan, ids: string[], fetchImpl = globalThis.fetch): Promise<Record<string, { usd: number; last_updated_at?: number }>> {
  return (await get(plan, "simple/price", { ids: ids.join(","), vs_currencies: "usd", include_last_updated_at: "true" }, fetchImpl)) as Record<string, { usd: number; last_updated_at?: number }>;
}
