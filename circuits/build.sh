#!/usr/bin/env bash
# Reproduces every circuit artifact: r1cs + wasm, the Groth16 keys from the
# Hermez powers of tau plus a public deterministic phase-2 beacon, the browser
# proving files in app/public/zk, and the verifying keys in programs/shield.
# DEV SETUP: the beacon is public, so anyone can derive the toxic waste and
# forge proofs. Devnet only; mainnet needs a real phase-2 ceremony.
set -euo pipefail
cd "$(dirname "$0")"

PTAU=ptau/powersOfTau28_hez_final_14.ptau
# Hash from the snarkjs README (blake2b-512); the file holds 2^14 constraints.
PTAU_B2=eeefbcf7c3803b523c94112023c7ff89558f9b8e0cf5d6cdcba3ade60f168af4a181c9c21774b94fbae6c90411995f7d854d02ebd93fb66043dbb06f17a831c1
# sha256("onyx-shield dev setup v1")
BEACON=$(printf 'onyx-shield dev setup v1' | sha256sum | cut -d' ' -f1)
SNARKJS="node node_modules/snarkjs/build/cli.cjs"
OUT=../app/public/zk

mkdir -p ptau build "$OUT"
[ -f "$PTAU" ] || curl -fsSL -o "$PTAU" https://circom.info/powersOfTau28_hez_final_14.ptau
echo "$PTAU_B2  $PTAU" | b2sum -c --quiet

for c in bet spend; do
  circom "src/$c.circom" --r1cs --wasm --O2 -l node_modules -o build
  $SNARKJS groth16 setup "build/$c.r1cs" "$PTAU" "build/${c}_0.zkey" >/dev/null
  $SNARKJS zkey beacon "build/${c}_0.zkey" "build/$c.zkey" "$BEACON" 10 -n="onyx-shield dev beacon" >/dev/null
  $SNARKJS zkey export verificationkey "build/$c.zkey" "build/${c}_vkey.json" >/dev/null
  cp "build/${c}_js/$c.wasm" "build/$c.zkey" "$OUT/"
  cp "build/${c}_vkey.json" "$OUT/${c}_vkey.json"
done

node export-vk.mjs build/bet_vkey.json build/spend_vkey.json > ../programs/shield/src/vk.rs
sha256sum "$OUT"/* | sed "s#$OUT/##"
