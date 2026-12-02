pragma circom 2.2.0;

include "lib.circom";

// Spend up to two notes of one asset into an exit amount (the program pays or
// mints it) and one change note of the same asset: in[0] + in[1] = out + exit.
// assetMode 0: asset = assetParam (withdraw, register, redeem).
// assetMode 1: asset = Poseidon(2, assetParam, s), s private (refund, side hidden).
template Spend(levels) {
    signal input root;
    signal input nullifier[2];
    signal input outCommitment;
    signal input assetMode;
    signal input assetParam;
    signal input exitAmount;
    signal input extDataHash;

    signal input inSk[2];
    signal input inAmount[2];
    signal input inBlinding[2];
    signal input inIndex[2];
    signal input inPath[2][levels];
    signal input s;
    signal input outAmount;
    signal input outInner;

    assetMode * (assetMode - 1) === 0;
    component hidden = BetAsset();
    hidden.market <== assetParam;
    hidden.side <== s;
    signal asset <== assetParam + assetMode * (hidden.out - assetParam);

    component ins = TwoInputs(levels);
    ins.root <== root;
    ins.asset <== asset;
    ins.nullifier <== nullifier;
    ins.sk <== inSk;
    ins.amount <== inAmount;
    ins.blinding <== inBlinding;
    ins.index <== inIndex;
    ins.path <== inPath;

    component out = OutputNote();
    out.amount <== outAmount;
    out.asset <== asset;
    out.inner <== outInner;
    out.commitment === outCommitment;

    component exitRange = Num2Bits(64);
    exitRange.in <== exitAmount;
    ins.total === outAmount + exitAmount;

    signal extSquare <== extDataHash * extDataHash;
}

component main {public [root, nullifier, outCommitment, assetMode, assetParam, exitAmount, extDataHash]} = Spend(20);
