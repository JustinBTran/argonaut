// What a maker checks before it signs, and every way a message can fail that check.
//
// The messages here are built with web3.js rather than written by hand, so each test is a
// transaction that would really assemble and really execute. The point of each one is a specific
// way a maker could be robbed by a message that looks, at a glance, like the trade it agreed to.
const { expect } = require("chai");
const w3 = require("web3-v1");
const { checkFill, REASONS, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM } = require("../src/validate");

// Fixed keys, so a failure names the same account every run.
const key = (seed) => {
  const b = Buffer.alloc(32, 0);
  Buffer.from(seed).copy(b);
  return new w3.PublicKey(b);
};
const MAKER = key("maker-signing-key");
const MAKER_USDC = key("maker-usdc-account");
const MAKER_IDRX = key("maker-idrx-account");
const USER = key("user-wallet");
const USER_USDC = key("user-usdc-account");
const USER_IDRX = key("user-idrx-account");
const THIEF = key("somewhere-else");
const USDC_MINT = key("usdc-mint");
const IDRX_MINT = key("idrx-mint");
const BLOCKHASH = "11111111111111111111111111111112";

/** A TransferChecked, laid out the way the token program reads it. */
function transferChecked({ source, mint, destination, authority, amount, decimals }) {
  const data = Buffer.alloc(10);
  data[0] = 12;
  data.writeBigUInt64LE(BigInt(amount), 1);
  data[9] = decimals;
  return new w3.TransactionInstruction({
    programId: new w3.PublicKey(TOKEN_PROGRAM),
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data,
  });
}

/** A bare Transfer: names no mint, so what it moves cannot be established from it. */
function bareTransfer({ source, destination, authority, amount }) {
  const data = Buffer.alloc(9);
  data[0] = 3;
  data.writeBigUInt64LE(BigInt(amount), 1);
  return new w3.TransactionInstruction({
    programId: new w3.PublicKey(TOKEN_PROGRAM),
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data,
  });
}

/** A v0 message from a list of instructions, with `payer` paying. */
function v0(instructions, { payer = USER, lookups = [], blockhash = BLOCKHASH } = {}) {
  const message = w3.MessageV0.compile({
    payerKey: payer,
    instructions,
    recentBlockhash: blockhash,
    addressLookupTableAccounts: lookups,
  });
  return new w3.VersionedTransaction(message);
}

// The trade: the maker pays out 1,600,000 IDRX base units and is paid 1,000,000 USDC base units.
const AGREED = {
  makerKey: MAKER.toBase58(),
  makerAccounts: [MAKER_USDC.toBase58(), MAKER_IDRX.toBase58()],
  payOut: { mint: IDRX_MINT.toBase58(), amount: "1600000", destination: USER_IDRX.toBase58(), source: MAKER_IDRX.toBase58() },
  receive: { mint: USDC_MINT.toBase58(), amount: "1000000" },
};

const makerPays = (over = {}) => transferChecked({
  source: MAKER_IDRX, mint: IDRX_MINT, destination: USER_IDRX, authority: MAKER,
  amount: "1600000", decimals: 2, ...over,
});
const userPays = (over = {}) => transferChecked({
  source: USER_USDC, mint: USDC_MINT, destination: MAKER_USDC, authority: USER,
  amount: "1000000", decimals: 6, ...over,
});

const check = (tx, expect_ = AGREED, opts = {}) => checkFill(tx, expect_, { web3: w3, ...opts });

describe("the fill a maker agreed to", () => {
  it("passes the trade that was actually agreed", () => {
    const out = check(v0([makerPays(), userPays()]));
    expect(out.ok, out.reason || "").to.equal(true);
    expect(out.detail.payOut.amount).to.equal("1600000");
    expect(out.detail.receive.amount).to.equal("1000000");
  });

  it("passes with a compute-budget instruction alongside, which is ordinary", () => {
    const out = check(v0([
      w3.ComputeBudgetProgram.setComputeUnitLimit({ units: 200000 }),
      w3.ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1000 }),
      makerPays(), userPays(),
    ]));
    expect(out.ok, out.reason || "").to.equal(true);
  });

  it("passes when the maker is paid MORE than agreed, which costs it nothing", () => {
    const out = check(v0([makerPays(), userPays({ amount: "1000001" })]));
    expect(out.ok, out.reason || "").to.equal(true);
  });

  it("takes a base64 message as readily as an object", () => {
    const tx = v0([makerPays(), userPays()]);
    const base64 = Buffer.from(tx.serialize()).toString("base64");
    expect(check(base64).ok).to.equal(true);
  });
});

describe("the maker paying out something other than what it agreed", () => {
  it("declines a larger amount", () => {
    const out = check(v0([makerPays({ amount: "1600001" }), userPays()]));
    expect(out.ok).to.equal(false);
    expect(out.reason).to.equal(REASONS.OUTGOING_WRONG_AMOUNT);
  });

  // Exact, not "at most". A maker asked to pay less than it priced is being handed a different
  // trade, and the difference is somebody else's profit.
  it("declines a SMALLER amount too", () => {
    const out = check(v0([makerPays({ amount: "1599999" }), userPays()]));
    expect(out.reason).to.equal(REASONS.OUTGOING_WRONG_AMOUNT);
  });

  it("declines a different destination", () => {
    const out = check(v0([makerPays({ destination: THIEF }), userPays()]));
    expect(out.reason).to.equal(REASONS.OUTGOING_WRONG_DESTINATION);
  });

  it("declines a different mint", () => {
    const out = check(v0([makerPays({ mint: USDC_MINT }), userPays()]));
    expect(out.reason).to.equal(REASONS.OUTGOING_WRONG_MINT);
  });

  // Two debits that add up to the agreed amount are still two debits, and the second one's
  // destination is its own.
  it("declines two outgoing transfers, rather than adding them up", () => {
    const out = check(v0([
      makerPays({ amount: "800000" }),
      makerPays({ amount: "800000", destination: THIEF }),
      userPays(),
    ]));
    expect(out.reason).to.equal(REASONS.MANY_OUTGOING_TRANSFERS);
  });

  it("declines a message where the maker pays out nothing at all", () => {
    const out = check(v0([userPays()]));
    expect(out.reason).to.equal(REASONS.NO_OUTGOING_TRANSFER);
  });

  // A bare Transfer names no mint, so "the right amount of the right token" cannot be
  // established: the account could hold a different mint than the one assumed.
  it("declines a bare Transfer out of the maker, rather than reading it charitably", () => {
    const out = check(v0([
      bareTransfer({ source: MAKER_IDRX, destination: USER_IDRX, authority: MAKER, amount: "1600000" }),
      userPays(),
    ]));
    expect(out.reason).to.equal(REASONS.OUTGOING_NOT_CHECKED);
  });
});

describe("the maker not being paid what it agreed", () => {
  it("declines when nothing pays the maker", () => {
    const out = check(v0([makerPays()]));
    expect(out.reason).to.equal(REASONS.NO_INCOMING_TRANSFER);
  });

  it("declines a short payment", () => {
    const out = check(v0([makerPays(), userPays({ amount: "999999" })]));
    expect(out.reason).to.equal(REASONS.INCOMING_SHORT);
  });

  it("declines being paid in the wrong token", () => {
    const out = check(v0([makerPays(), userPays({ mint: IDRX_MINT })]));
    expect(out.reason).to.equal(REASONS.INCOMING_WRONG_MINT);
  });

  it("declines a bare Transfer paying the maker, which cannot be checked either", () => {
    const out = check(v0([
      makerPays(),
      bareTransfer({ source: USER_USDC, destination: MAKER_USDC, authority: USER, amount: "1000000" }),
    ]));
    expect(out.reason).to.equal(REASONS.OUTGOING_NOT_CHECKED);
  });
});

describe("who pays the network fee", () => {
  // A maker as fee payer is paying for somebody else's transaction, and for every retry of it.
  it("declines a message where the maker is the fee payer", () => {
    const out = check(v0([makerPays(), userPays()], { payer: MAKER }));
    expect(out.reason).to.equal(REASONS.MAKER_IS_FEE_PAYER);
  });
});

describe("accounts the message does not write out in full", () => {
  // The check that matters most for v0. An account from a lookup table is chosen by whoever
  // assembled the message and fetched from a chain the maker is not reading, so the maker would
  // be agreeing to move funds between accounts it cannot see in the bytes in front of it.
  it("declines when a maker account comes from a lookup table", () => {
    const table = new w3.AddressLookupTableAccount({
      key: key("some-lookup-table"),
      state: {
        deactivationSlot: BigInt("18446744073709551615"),
        lastExtendedSlot: 0,
        lastExtendedSlotStartIndex: 0,
        addresses: [MAKER_IDRX, USER_IDRX, IDRX_MINT],
      },
    });
    const tx = v0([makerPays(), userPays()], { lookups: [table] });
    // Confirm the fixture really does hide the account, or the test proves nothing.
    const statics = tx.message.staticAccountKeys.map((k) => k.toBase58());
    expect(statics, "the fixture must actually move it into the table").to.not.include(MAKER_IDRX.toBase58());

    // Blind: the table was not read, so the account has no name. Declined for exactly that --
    // not for the account being the maker's, which cannot be established without the table.
    const blind = check(tx);
    expect(blind.ok).to.equal(false);
    expect(blind.reason).to.equal(REASONS.UNINSPECTABLE_ACCOUNTS);

    // With the table read, the account has a name and the real objection can be stated.
    const seeing = check(tx, AGREED, {
      lookupTables: { [table.key.toBase58()]: table.state.addresses.map((a) => a.toBase58()) },
    });
    expect(seeing.ok).to.equal(false);
    expect(seeing.reason).to.equal(REASONS.MAKER_ACCOUNT_FROM_LOOKUP_TABLE);
    expect(seeing.detail).to.equal(MAKER_IDRX.toBase58());
  });

  // The other half of the same rule: a message using tables is fine once they are read and
  // nothing of the maker's is in them. Without this, the strictness above would be indistinct
  // from refusing every route that uses a lookup table at all.
  it("accepts a table-using message once the tables are read and hold nothing of the maker's", () => {
    const table = new w3.AddressLookupTableAccount({
      key: key("pool-accounts-table"),
      state: {
        deactivationSlot: BigInt("18446744073709551615"),
        lastExtendedSlot: 0,
        lastExtendedSlotStartIndex: 0,
        addresses: [key("pool-vault-a"), key("pool-vault-b")],
      },
    });
    const poolLeg = new w3.TransactionInstruction({
      programId: key("some-amm-program"),
      keys: [
        { pubkey: key("pool-vault-a"), isSigner: false, isWritable: true },
        { pubkey: key("pool-vault-b"), isSigner: false, isWritable: true },
      ],
      data: Buffer.from([1]),
    });
    const tx = v0([makerPays(), userPays(), poolLeg], { lookups: [table] });
    const out = check(tx, AGREED, {
      lookupTables: { [table.key.toBase58()]: table.state.addresses.map((a) => a.toBase58()) },
    });
    expect(out.ok, out.reason || "").to.equal(true);
    expect(out.detail.lookupTables).to.equal(1);
  });

  it("declines when only SOME of the tables feeding a token instruction were read", () => {
    const read = new w3.AddressLookupTableAccount({
      key: key("table-one"),
      state: { deactivationSlot: BigInt("18446744073709551615"), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0,
               addresses: [key("vault-one")] },
    });
    const unread = new w3.AddressLookupTableAccount({
      key: key("table-two"),
      state: { deactivationSlot: BigInt("18446744073709551615"), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0,
               addresses: [key("vault-two")] },
    });
    // A token instruction, because that is where a nameless account changes the answer: an
    // unnamed source could be a maker account, and a transfer this cannot see is a transfer it
    // cannot count.
    const leg = transferChecked({
      source: key("vault-one"), mint: key("vault-two"), destination: key("vault-one"),
      authority: USER, amount: "1", decimals: 0,
    });
    const tx = v0([makerPays(), userPays(), leg], { lookups: [read, unread] });
    const out = check(tx, AGREED, {
      lookupTables: { [read.key.toBase58()]: read.state.addresses.map((a) => a.toBase58()) },
    });
    expect(out.reason, "one unread table is enough").to.equal(REASONS.UNINSPECTABLE_ACCOUNTS);
  });

  // The other side of the same rule. An instruction from some other program, using accounts this
  // cannot name, is not a decline: it was never handed the maker's signing key, so whatever those
  // accounts are, it cannot spend the maker's. Declining it would mean a maker could not sign
  // alongside any route whose tables it had not read -- a permanent cost for no gain.
  it("allows an unread table feeding an instruction that cannot act as the maker", () => {
    const unread = new w3.AddressLookupTableAccount({
      key: key("amm-table"),
      state: { deactivationSlot: BigInt("18446744073709551615"), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0,
               addresses: [key("amm-vault")] },
    });
    const leg = new w3.TransactionInstruction({
      programId: key("some-amm-program"),
      keys: [{ pubkey: key("amm-vault"), isSigner: false, isWritable: true }],
      data: Buffer.from([1]),
    });
    const tx = v0([makerPays(), userPays(), leg], { lookups: [unread] });
    const out = check(tx, AGREED, { lookupTables: {} });
    expect(out.ok, out.reason || "").to.equal(true);
  });

  it("is happy when the tables hold only accounts that are not the maker's", () => {
    const table = new w3.AddressLookupTableAccount({
      key: key("another-lookup-table"),
      state: {
        deactivationSlot: BigInt("18446744073709551615"),
        lastExtendedSlot: 0,
        lastExtendedSlotStartIndex: 0,
        addresses: [key("unrelated-pool-vault"), key("another-unrelated")],
      },
    });
    const out = check(v0([makerPays(), userPays()], { lookups: [table] }));
    expect(out.ok, out.reason || "").to.equal(true);
  });
});

describe("anything else that could act as the maker", () => {
  // The broadest check: whatever the instruction is, if it holds the maker's signing key it is in
  // a position to spend from the maker's accounts, and it was not agreed to.
  it("declines a second instruction handed the maker's signing key", () => {
    const nosy = new w3.TransactionInstruction({
      programId: key("some-other-program"),
      keys: [
        { pubkey: MAKER_USDC, isSigner: false, isWritable: true },
        { pubkey: MAKER, isSigner: true, isWritable: false },
      ],
      data: Buffer.from([1, 2, 3]),
    });
    const out = check(v0([makerPays(), userPays(), nosy]));
    expect(out.ok).to.equal(false);
    expect(out.reason).to.equal(REASONS.MAKER_AUTHORITY_ELSEWHERE);
    expect(out.detail).to.match(/signing key/);
  });

  // The loosening this rule buys, and the reason it is sound: a program that is not the owner of
  // a token account cannot mutate it, and one that was not handed the maker's key cannot call the
  // token program as the maker. Naming the account gets it a read and nothing else. Refusing this
  // is what forced a list of permitted programs, and the list is what breaks when a wallet ships.
  it("allows an instruction that only names a maker token account", () => {
    const nosy = new w3.TransactionInstruction({
      programId: key("some-other-program"),
      keys: [{ pubkey: MAKER_USDC, isSigner: false, isWritable: true }],
      data: Buffer.from([1, 2, 3]),
    });
    const out = check(v0([makerPays(), userPays(), nosy]));
    expect(out.ok, out.reason || "").to.equal(true);
  });

  it("leaves an instruction touching nothing of the maker's alone", () => {
    const elsewhere = new w3.TransactionInstruction({
      programId: key("some-other-program"),
      keys: [{ pubkey: USER_USDC, isSigner: false, isWritable: true }],
      data: Buffer.from([1]),
    });
    const out = check(v0([makerPays(), userPays(), elsewhere]));
    expect(out.ok, out.reason || "").to.equal(true);
  });

  // None of these move money by themselves, which is exactly why they are easy to miss -- and
  // each one would outlive this fill and apply to the next.
  it("declines an Approve that hands a maker account to a new delegate", () => {
    const data = Buffer.alloc(9);
    data[0] = 4;
    data.writeBigUInt64LE(BigInt("999999999"), 1);
    const approve = new w3.TransactionInstruction({
      programId: new w3.PublicKey(TOKEN_PROGRAM),
      keys: [
        { pubkey: MAKER_IDRX, isSigner: false, isWritable: true },
        { pubkey: THIEF, isSigner: false, isWritable: false },
        { pubkey: MAKER, isSigner: true, isWritable: false },
      ],
      data,
    });
    const out = check(v0([makerPays(), userPays(), approve]));
    expect(out.reason).to.equal(REASONS.DELEGATION_CHANGE);
  });

  it("declines a SetAuthority over a maker account", () => {
    const data = Buffer.from([6, 2, 1, ...new Array(32).fill(7)]);
    const setAuthority = new w3.TransactionInstruction({
      programId: new w3.PublicKey(TOKEN_PROGRAM),
      keys: [
        { pubkey: MAKER_IDRX, isSigner: false, isWritable: true },
        { pubkey: MAKER, isSigner: true, isWritable: false },
      ],
      data,
    });
    const out = check(v0([makerPays(), userPays(), setAuthority]));
    expect(out.reason).to.equal(REASONS.DELEGATION_CHANGE);
  });

  it("declines a CloseAccount on a maker account", () => {
    const close = new w3.TransactionInstruction({
      programId: new w3.PublicKey(TOKEN_PROGRAM),
      keys: [
        { pubkey: MAKER_USDC, isSigner: false, isWritable: true },
        { pubkey: THIEF, isSigner: false, isWritable: true },
        { pubkey: MAKER, isSigner: true, isWritable: false },
      ],
      data: Buffer.from([9]),
    });
    const out = check(v0([makerPays(), userPays(), close]));
    expect(out.reason).to.equal(REASONS.DELEGATION_CHANGE);
  });
});

describe("a message that does not expire", () => {
  // A nonce makes the transaction valid indefinitely, so a maker's signature could be held and
  // used days later at a price from the past. Every bit of safety in a short-lived quote rests
  // on the message expiring with its blockhash.
  it("declines a durable nonce", () => {
    const advance = new w3.TransactionInstruction({
      programId: new w3.PublicKey(SYSTEM_PROGRAM),
      keys: [
        { pubkey: key("nonce-account"), isSigner: false, isWritable: true },
        { pubkey: new w3.PublicKey("SysvarRecentB1ockHashes11111111111111111111"), isSigner: false, isWritable: false },
        { pubkey: USER, isSigner: true, isWritable: false },
      ],
      data: Buffer.from([4, 0, 0, 0]),
    });
    const out = check(v0([advance, makerPays(), userPays()]));
    expect(out.reason).to.equal(REASONS.DURABLE_NONCE);
  });

  it("still sees the nonce when compute-budget instructions come first", () => {
    const advance = new w3.TransactionInstruction({
      programId: new w3.PublicKey(SYSTEM_PROGRAM),
      keys: [{ pubkey: key("nonce-account"), isSigner: false, isWritable: true }],
      data: Buffer.from([4, 0, 0, 0]),
    });
    const out = check(v0([
      w3.ComputeBudgetProgram.setComputeUnitLimit({ units: 200000 }),
      advance, makerPays(), userPays(),
    ]));
    expect(out.reason).to.equal(REASONS.DURABLE_NONCE);
  });
});

describe("a blockhash the maker does not recognise", () => {
  it("declines one that is not in the list the caller believes current", () => {
    const out = check(v0([makerPays(), userPays()]), AGREED, {
      recentBlockhashes: ["11111111111111111111111111111113"],
    });
    expect(out.reason).to.equal(REASONS.STALE_BLOCKHASH);
  });

  it("accepts one that is", () => {
    const out = check(v0([makerPays(), userPays()]), AGREED, { recentBlockhashes: [BLOCKHASH] });
    expect(out.ok, out.reason || "").to.equal(true);
  });

  // Recency cannot be judged from the bytes alone, so a caller that passes nothing relies on the
  // nonce check and its own expiry instead.
  it("does not insist when the caller has not said what is current", () => {
    expect(check(v0([makerPays(), userPays()])).ok).to.equal(true);
  });
});

describe("mints whose transfers cannot be checked exactly", () => {
  it("declines a Token-2022 instruction rather than approximating it", () => {
    const t22 = new w3.TransactionInstruction({
      programId: new w3.PublicKey(TOKEN_2022_PROGRAM),
      keys: [{ pubkey: MAKER_IDRX, isSigner: false, isWritable: true }],
      data: Buffer.from([12, 0, 0, 0, 0, 0, 0, 0, 0, 2]),
    });
    const out = check(v0([t22, userPays()]));
    expect(out.reason).to.equal(REASONS.TOKEN_2022);
  });
});

describe("how this behaves when it cannot understand the message", () => {
  // A maker that declines a fill it could not read loses one trade. A maker that signs one it
  // could not read loses inventory. So nothing here throws for anything about the message.
  it("declines rather than throwing on bytes that are not a transaction", () => {
    const out = check("bm90LWEtdHJhbnNhY3Rpb24=");
    expect(out.ok).to.equal(false);
    expect(out.reason).to.equal(REASONS.UNREADABLE);
  });

  it("declines a legacy message, which this does not read", () => {
    const legacy = new w3.Transaction().add(makerPays());
    legacy.recentBlockhash = BLOCKHASH;
    legacy.feePayer = USER;
    const bytes = legacy.serialize({ requireAllSignatures: false, verifySignatures: false });
    const out = check(Buffer.from(bytes).toString("base64"));
    expect(out.ok).to.equal(false);
  });

  // The one thing that does throw: being called wrong is a bug in the maker's own code, and
  // failing quietly would mean signing without checking.
  it("throws if it is not given the library it needs, rather than passing", () => {
    expect(() => checkFill(v0([makerPays(), userPays()]), AGREED, {})).to.throw(/needs @solana\/web3\.js/);
  });
});

// A wallet asked to sign without sending appends an assertion of its own, unasked. Nothing here
// names Lighthouse, or any other program: a guard passes because it was not handed the maker's
// signing key, which is also why the guard a wallet ships next year passes without a release.
describe("a guard instruction a wallet appends", () => {
  const LIGHTHOUSE = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";
  const guard = (programId, keys, data = [1, 2, 3]) => new w3.TransactionInstruction({
    programId: new w3.PublicKey(programId), keys, data: Buffer.from(data),
  });
  const reads = (pubkey) => ({ pubkey, isSigner: false, isWritable: false });

  it("passes when it only reads the user's accounts", () => {
    const out = check(v0([makerPays(), userPays(), guard(LIGHTHOUSE, [reads(USER_IDRX)])]));
    expect(out.ok, out.reason || "").to.equal(true);
  });

  it("passes when it reads a maker account, which is the wallet checking the maker's side", () => {
    const out = check(v0([makerPays(), userPays(), guard(LIGHTHOUSE, [reads(MAKER_IDRX), reads(MAKER_USDC)])]));
    expect(out.ok, out.reason || "").to.equal(true);
  });

  // The property that matters, and the one a program list could never have: this guard is from a
  // program that does not exist yet, and it is treated exactly like the one that does.
  it("passes for a guard program this file has never heard of", () => {
    const out = check(v0([makerPays(), userPays(), guard(key("some-future-guard"), [reads(MAKER_IDRX)])]));
    expect(out.ok, out.reason || "").to.equal(true);
  });

  // A write flag is not what the rule turns on, and must not be: a v0 message carries one write
  // flag per ACCOUNT, and the fill's own transfers write-lock the maker's token accounts, so a
  // guard naming one cannot be told apart from a guard writing it. It does not need to be: the
  // write lock buys the program nothing it can use.
  it("passes even when the maker account it names is write-locked", () => {
    const out = check(v0([
      makerPays(), userPays(),
      guard(LIGHTHOUSE, [{ pubkey: MAKER_IDRX, isSigner: false, isWritable: true }]),
    ]));
    expect(out.ok, out.reason || "").to.equal(true);
  });

  // And the line a guard does not get to cross, whatever program it claims to be.
  it("is refused when it is handed the maker's signing key", () => {
    const out = check(v0([
      makerPays(), userPays(),
      guard(LIGHTHOUSE, [{ pubkey: MAKER, isSigner: true, isWritable: false }]),
    ]));
    expect(out.reason).to.equal(REASONS.MAKER_AUTHORITY_ELSEWHERE);
  });

  // The exemption is for the guard, not for the fill it rides on: every other check still runs.
  it("does not let a second payout past the transfer count", () => {
    const out = check(v0([makerPays(), makerPays(), userPays(), guard(LIGHTHOUSE, [reads(USER_IDRX)])]));
    expect(out.reason).to.equal(REASONS.MANY_OUTGOING_TRANSFERS);
  });

  it("passes when it reads an account from a table the desk did not read", () => {
    const unread = new w3.AddressLookupTableAccount({
      key: key("guard-table"),
      state: { deactivationSlot: BigInt("18446744073709551615"), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0,
               addresses: [key("some-oracle-account")] },
    });
    const tx = v0([makerPays(), userPays(), guard(LIGHTHOUSE, [reads(key("some-oracle-account"))])], { lookups: [unread] });
    const out = check(tx, AGREED, { lookupTables: {} });
    expect(out.ok, out.reason || "").to.equal(true);
  });
});
