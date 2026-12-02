// Relayer for shield proofs. The browser proves, then posts only the proof
// instruction data and where it points (a market, or a withdraw destination).
// The relayer pays SOL and takes the USDC fee written into the proof. It
// simulates first, so a bad proof costs it nothing, and it never sees a key.
import { NextRequest, NextResponse } from "next/server";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { IX, marketPda, PROOF_DATA_LEN, proofFee, proofIxFromData } from "@onyx/shield/program";
import { relayIx, RelayError } from "@onyx/shield/relay";
import { apiError, BadInput, clientIp, pubkey, rateLimited, readJson, tooManyRequests } from "@/lib/apiGuard";
import { RELAY_FEE, RELAY_WITHDRAW_FEE, relayer, shieldConfig, shieldConn } from "@/lib/shieldServer";

const IP_MAX = 20;
const IP_WINDOW_MS = 10 * 60_000;
const PROOF_TAGS: number[] = [IX.bet, IX.withdraw, IX.register, IX.redeem, IX.refund];
let relayerTokenReady = false;

export async function POST(req: NextRequest) {
  try {
    if (rateLimited(`shield-relay:${clientIp(req)}`, IP_MAX, IP_WINDOW_MS)) return tooManyRequests();
    const body = await readJson(req);
    const data = Buffer.from(String(body.data ?? ""), "base64");
    if (data.length !== PROOF_DATA_LEN || !PROOF_TAGS.includes(data[0])) throw new BadInput("not a shield proof");

    const conn = shieldConn();
    const cfg = await shieldConfig(conn);
    const { payer, token } = relayer(cfg);
    const withdraw = data[0] === IX.withdraw;
    const fee = proofFee(data);
    if (fee < (withdraw ? RELAY_WITHDRAW_FEE : RELAY_FEE)) throw new BadInput(`relayer fee below ${withdraw ? RELAY_WITHDRAW_FEE : RELAY_FEE}`);

    // The fee lands in the relayer's own token account, so it has to exist.
    if (!relayerTokenReady) {
      if (!(await conn.getAccountInfo(token))) {
        await relayIx(conn, payer, [createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, token, payer.publicKey, cfg.usdcMint)]);
      }
      relayerTokenReady = true;
    }

    const extra: TransactionInstruction[] = [];
    let target: PublicKey;
    if (withdraw) {
      // Any wallet can receive: the relayer creates its USDC account in the same transaction.
      const owner = pubkey(body.recipientOwner, "recipientOwner");
      target = getAssociatedTokenAddressSync(cfg.usdcMint, owner, true);
      extra.push(createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, target, owner, cfg.usdcMint));
    } else {
      const market = String(body.market ?? "");
      if (!/^\d{1,18}$/.test(market)) throw new BadInput("invalid market");
      target = marketPda(BigInt(market));
    }

    const r = await relayIx(conn, payer, [...extra, proofIxFromData(payer.publicKey, data, token, target)]);
    return NextResponse.json({ ok: true, signature: r.signature, cu: r.cu, bytes: r.bytes });
  } catch (err) {
    if (err instanceof RelayError) return NextResponse.json({ ok: false, error: err.message }, { status: 400 });
    return apiError(err);
  }
}
