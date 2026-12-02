pragma circom 2.2.0;

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/bitify.circom";
include "circomlib/circuits/comparators.circom";

// Root of a depth-`levels` Poseidon(2) tree. The path bits come from `index`
// (Num2Bits also bounds index < 2^levels), so a note has exactly one position
// and so exactly one nullifier.
template MerkleRoot(levels) {
    signal input leaf;
    signal input index;
    signal input path[levels];
    signal output root;

    component bits = Num2Bits(levels);
    bits.in <== index;
    component h[levels];
    signal cur[levels + 1];
    signal left[levels];
    cur[0] <== leaf;
    for (var i = 0; i < levels; i++) {
        left[i] <== cur[i] + bits.out[i] * (path[i] - cur[i]);
        h[i] = Poseidon(2);
        h[i].inputs[0] <== left[i];
        h[i].inputs[1] <== cur[i] + path[i] - left[i];
        cur[i + 1] <== h[i].out;
    }
    root <== cur[levels];
}

// commitment = Poseidon(amount, asset, Poseidon(Poseidon(sk), blinding))
// nullifier  = Poseidon(sk, commitment, index)
// A zero-amount input is a dummy: its membership is not checked.
template InputNote(levels) {
    signal input root;
    signal input asset;
    signal input sk;
    signal input amount;
    signal input blinding;
    signal input index;
    signal input path[levels];
    signal output nullifier;

    component range = Num2Bits(64);
    range.in <== amount;

    component pk = Poseidon(1);
    pk.inputs[0] <== sk;
    component inner = Poseidon(2);
    inner.inputs[0] <== pk.out;
    inner.inputs[1] <== blinding;
    component cm = Poseidon(3);
    cm.inputs[0] <== amount;
    cm.inputs[1] <== asset;
    cm.inputs[2] <== inner.out;

    component tree = MerkleRoot(levels);
    tree.leaf <== cm.out;
    tree.index <== index;
    tree.path <== path;
    (tree.root - root) * amount === 0;

    component nf = Poseidon(3);
    nf.inputs[0] <== sk;
    nf.inputs[1] <== cm.out;
    nf.inputs[2] <== index;
    nullifier <== nf.out;
}

template OutputNote() {
    signal input amount;
    signal input asset;
    signal input inner;
    signal output commitment;

    component range = Num2Bits(64);
    range.in <== amount;
    component cm = Poseidon(3);
    cm.inputs[0] <== amount;
    cm.inputs[1] <== asset;
    cm.inputs[2] <== inner;
    commitment <== cm.out;
}

// Both inputs of one proof, sharing `asset`. Exposes the summed amount and
// forbids spending the same note twice in one proof.
template TwoInputs(levels) {
    signal input root;
    signal input asset;
    signal input nullifier[2];
    signal input sk[2];
    signal input amount[2];
    signal input blinding[2];
    signal input index[2];
    signal input path[2][levels];
    signal output total;

    component note[2];
    for (var i = 0; i < 2; i++) {
        note[i] = InputNote(levels);
        note[i].root <== root;
        note[i].asset <== asset;
        note[i].sk <== sk[i];
        note[i].amount <== amount[i];
        note[i].blinding <== blinding[i];
        note[i].index <== index[i];
        note[i].path <== path[i];
        note[i].nullifier === nullifier[i];
    }
    component same = IsEqual();
    same.in[0] <== nullifier[0];
    same.in[1] <== nullifier[1];
    same.out === 0;
    total <== amount[0] + amount[1];
}

// Asset ids: USDC = 1, bet(market, side) = Poseidon(2, market, side),
// WIN(market) = Poseidon(3, market).
template BetAsset() {
    signal input market;
    signal input side;
    signal output out;
    side * (side - 1) === 0;
    component h = Poseidon(3);
    h.inputs[0] <== 2;
    h.inputs[1] <== market;
    h.inputs[2] <== side;
    out <== h.out;
}
