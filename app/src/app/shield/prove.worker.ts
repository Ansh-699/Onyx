// Proving off the main thread. The page posts a job (notes, key, blindings,
// the full leaf list); the worker rebuilds the tree, proves with snarkjs and
// returns only the instruction data the relayer needs.
import { betData, spendData } from "@onyx/shield/program";
import { proveBet, proveRedeem, proveRefund, proveRegister, proveWithdraw } from "@onyx/shield/prove";
import { MerkleTree } from "@onyx/shield/tree";

export type ProveKind = "bet" | "withdraw" | "register" | "redeem" | "refund";
export type ProveJob = { id: number; kind: ProveKind; leaves: bigint[]; args: Record<string, unknown> };
export type ProveResult = { id: number; ok: true; data: string; ms: number } | { id: number; ok: false; error: string };

const artifacts = (circuit: "bet" | "spend") => ({ wasm: `/zk/${circuit}.wasm`, zkey: `/zk/${circuit}.zkey` });

addEventListener("message", async (e: MessageEvent<ProveJob>) => {
  const { id, kind, leaves, args } = e.data;
  try {
    const t = performance.now();
    const a = { ...args, tree: new MerkleTree(leaves), artifacts: artifacts(kind === "bet" ? "bet" : "spend") } as never;
    const data =
      kind === "bet"
        ? betData(await proveBet(a))
        : spendData(await { withdraw: proveWithdraw, register: proveRegister, redeem: proveRedeem, refund: proveRefund }[kind](a));
    postMessage({ id, ok: true, data: data.toString("base64"), ms: Math.round(performance.now() - t) } satisfies ProveResult);
  } catch (err) {
    postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) } satisfies ProveResult);
  }
});
