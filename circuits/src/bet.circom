pragma circom 2.2.0;

include "lib.circom";

// Spend up to two USDC notes into one bet note (amount = stake, side private)
// and one USDC change note: in[0] + in[1] = stake + change + fee.
template Bet(levels) {
    signal input root;
    signal input nullifier[2];
    signal input outCommitment[2];
    signal input market;
    signal input stake;
    signal input fee;
    signal input extDataHash;

    signal input inSk[2];
    signal input inAmount[2];
    signal input inBlinding[2];
    signal input inIndex[2];
    signal input inPath[2][levels];
    signal input side;
    signal input betInner;
    signal input changeAmount;
    signal input changeInner;

    component ins = TwoInputs(levels);
    ins.root <== root;
    ins.asset <== 1;
    ins.nullifier <== nullifier;
    ins.sk <== inSk;
    ins.amount <== inAmount;
    ins.blinding <== inBlinding;
    ins.index <== inIndex;
    ins.path <== inPath;

    component betAsset = BetAsset();
    betAsset.market <== market;
    betAsset.side <== side;

    component bet = OutputNote();
    bet.amount <== stake;
    bet.asset <== betAsset.out;
    bet.inner <== betInner;
    bet.commitment === outCommitment[0];

    component change = OutputNote();
    change.amount <== changeAmount;
    change.asset <== 1;
    change.inner <== changeInner;
    change.commitment === outCommitment[1];

    component feeRange = Num2Bits(64);
    feeRange.in <== fee;
    ins.total === stake + changeAmount + fee;

    // Ties extDataHash into a constraint so the proof commits to it.
    signal extSquare <== extDataHash * extDataHash;
}

component main {public [root, nullifier, outCommitment, market, stake, fee, extDataHash]} = Bet(20);
