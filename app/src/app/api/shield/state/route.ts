// The shield pool's public state for the /shield page: the full leaf list, the
// full spent-nullifier list, markets, CoinGecko spot prices and relayer fees.
// The same answer for every caller: nothing here depends on who asks, so the
// server never learns which notes a visitor is looking for.
import { NextResponse } from "next/server";
import { shieldState } from "@/lib/shieldServer";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return NextResponse.json(await shieldState(), { headers: { "cache-control": "public, max-age=3" } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    // Known, safe-to-show states: not deployed yet, or the indexer still catching up.
    if (/not initialized|indexer behind/.test(msg)) return NextResponse.json({ ok: false, error: msg }, { status: 503 });
    console.error(err);
    return NextResponse.json({ ok: false, error: "internal error" }, { status: 500 });
  }
}
