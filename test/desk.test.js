// The reference desk, run against a stubbed venue socket with a stub clock. Everything external
// is injected, so these are the real decisions at whatever speed the test likes.
const { expect } = require("chai");
const w3 = require("web3-v1");
const { createDesk, counterAmountFor, DESK_DECLINES } = require("../src/desk");
const { REASONS, TOKEN_PROGRAM } = require("../src/validate");
const { DECLINES } = require("../src/last-look");

const key = (seed) => {
  const b = Buffer.alloc(32, 0);
  Buffer.from(seed).copy(b);
  return new w3.PublicKey(b);
};
const MAKER = key("desk-signing-key");
const MAKER_USDC = key("desk-usdc");
const MAKER_IDRX = key("desk-idrx");
const USER = key("taker");
const USER_USDC = key("taker-usdc");
const USER_IDRX = key("taker-idrx");
const USDC = key("usdc-mint");
const IDRX = key("idrx-mint");
const BLOCKHASH = "11111111111111111111111111111112";

function transferChecked({ source, mint, destination, authority, amount }) {
  const data = Buffer.alloc(10);
  data[0] = 12;
  data.writeBigUInt64LE(BigInt(amount), 1);
  data[9] = 6;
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

/** The transaction the venue would really build for a fill on the desk's ask. */
const fillTx = ({ payAmount = "1620000", getAmount = "1000000", payTo = USER_IDRX } = {}) =>
  new w3.VersionedTransaction(w3.MessageV0.compile({
    payerKey: USER,
    instructions: [
      transferChecked({ source: MAKER_IDRX, mint: IDRX, destination: payTo, authority: MAKER, amount: payAmount }),
      transferChecked({ source: USER_USDC, mint: USDC, destination: MAKER_USDC, authority: USER, amount: getAmount }),
    ],
    recentBlockhash: BLOCKHASH,
  }));

function fakeStream() {
  const sent = [];
  let handler = null;
  return {
    sent,
    send: (m) => sent.push(m),
    onMessage: (fn) => { handler = fn; },
    connected: () => true,
    deliver: (m) => handler && handler(m),
    books: () => sent.filter((m) => m.type === "book"),
    last: (type) => [...sent].reverse().find((m) => m.type === type) || null,
  };
}

function fakeTimers() {
  let next = 1;
  const queued = new Map();
  return {
    set: (fn) => { const id = next++; queued.set(id, fn); return id; },
    clear: (id) => { queued.delete(id); },
    tick: () => { const fns = [...queued.values()]; queued.clear(); for (const f of fns) f(); },
    size: () => queued.size,
    // Fire a callback the desk thinks it cancelled, to check it does not act on it anyway.
    fireStale: (fn) => fn(),
    staleOf: (id) => queued.get(id),
  };
}

const PAIRS = [{
  pair: "USDC/IDRX",
  // What the venue calls the pair...
  base: "USDC", quote: "IDRX",
  // ...and what the chain calls the tokens. Both, because they are not interchangeable.
  baseMint: USDC.toBase58(), quoteMint: IDRX.toBase58(),
  baseAccount: MAKER_USDC.toBase58(), quoteAccount: MAKER_IDRX.toBase58(),
  size: "1000000",
}];

function desk(over = {}) {
  const stream = over.stream || fakeStream();
  const timers = over.timers || fakeTimers();
  const signed = [];
  const d = createDesk({
    pairs: PAIRS,
    signingKey: {
      address: MAKER.toBase58(),
      sign: async (tx) => { signed.push(tx); return "a-signature"; },
    },
    feed: over.feed || { rate: () => "1.6", ageMs: () => 100 },
    second: over.second === undefined ? null : over.second,
    stream,
    web3: w3,
    now: () => 1000,
    setTimer: timers.set,
    clearTimer: timers.clear,
    log: over.log || (() => {}),
    ...over.config,
  });
  return { d, stream, timers, signed };
}

describe("a maker desk showing prices", () => {
  it("quotes both sides around the feed, inside its spread", () => {
    const { d, stream } = desk();
    d.push();
    const book = stream.last("book");
    expect(book.pair).to.equal("USDC/IDRX");
    expect(book.expiresInSec).to.equal(15);
    // 20 bps around 1.6 is 1.6 +/- 0.0016.
    expect(book.bids[0].price).to.equal("1.5984");
    expect(book.asks[0].price).to.equal("1.6016");
    expect(book.bids[0].size).to.equal("1000000");
  });

  it("keeps pushing on its own, with a rising sequence number", () => {
    const { d, stream, timers } = desk();
    d.start();
    expect(stream.books()).to.have.length(1);
    timers.tick();
    timers.tick();
    const seqs = stream.books().map((b) => b.seq);
    expect(seqs).to.deep.equal([1, 2, 3]);
    d.stop();
  });

  it("stops pushing once stopped", () => {
    const { d, timers } = desk();
    d.start();
    d.stop();
    expect(timers.size(), "no timer left armed").to.equal(0);
    expect(d.bookOf("USDC/IDRX"), "and the books are let go of, not kept").to.equal(null);
    timers.tick();
    expect(timers.size(), "and nothing re-armed itself").to.equal(0);
  });

  // The timer can already have fired by the time stop() runs. Cancelling it is then too late,
  // so the callback has to decline to do anything of its own accord.
  it("does not get one last book out when its timer fires during a stop", () => {
    const stream = fakeStream();
    let armed = null;
    const d = createDesk({
      pairs: PAIRS,
      signingKey: { address: MAKER.toBase58(), sign: async () => "sig" },
      feed: { rate: () => "1.6", ageMs: () => 100 },
      stream, web3: w3,
      setTimer: (fn) => { armed = fn; return 1; },
      clearTimer: () => {},
    });
    d.start();
    const before = stream.books().length;
    d.stop();
    armed();
    expect(stream.books().length, "the stopped desk published nothing more").to.equal(before);
  });

  it("never shows more than it holds", () => {
    const { d, stream } = desk({
      config: { balances: { of: (a) => (a === MAKER_USDC.toBase58() ? 250000n : 999999999999n) } },
    });
    d.push();
    const book = stream.last("book");
    expect(book.asks[0].size, "capped to the base inventory").to.equal("250000");
    expect(book.bids[0].size, "the other side is untouched").to.equal("1000000");
  });

  it("shows nothing for a side it holds nothing on", () => {
    const { d, stream } = desk({ config: { balances: { of: () => 0n } } });
    d.push();
    expect(stream.last("book"), "no book at all rather than a zero-size one").to.equal(null);
    expect(d.pausedFor("USDC/IDRX"), "and it says why").to.equal("nothing_to_quote");
  });
});

describe("a desk that should stop quoting", () => {
  it("pauses on a stale feed", () => {
    const log = [];
    const { d, stream } = desk({ feed: { rate: () => "1.6", ageMs: () => 60000 }, log: (e, f) => log.push([e, f]) });
    d.push();
    expect(stream.last("book")).to.equal(null);
    expect(d.pausedFor("USDC/IDRX")).to.match(/feed_stale/);
    expect(log.some(([e]) => e === "maker_desk_paused")).to.equal(true);
  });

  it("pauses when the feed has no rate at all", () => {
    const { d } = desk({ feed: { rate: () => null, ageMs: () => 100 } });
    d.push();
    expect(d.pausedFor("USDC/IDRX")).to.equal("no_rate");
  });

  // A second feed disagreeing does not say which one is wrong, so the desk stops rather than
  // picking. Quoting the wrong one of two rates that far apart is how a desk gets emptied.
  it("pauses when a second feed disagrees by too much", () => {
    const { d } = desk({ second: { rate: () => "1.9", ageMs: () => 100 } });
    d.push();
    expect(d.pausedFor("USDC/IDRX")).to.match(/feeds_disagree/);
  });

  it("keeps quoting when the second feed agrees closely enough", () => {
    const { d, stream } = desk({ second: { rate: () => "1.605", ageMs: () => 100 } });
    d.push();
    expect(stream.last("book"), "within 100 bps").to.not.equal(null);
    expect(d.pausedFor("USDC/IDRX")).to.equal(null);
  });

  it("pauses when the second feed goes silent, rather than trusting the first alone", () => {
    const { d } = desk({ second: { rate: () => null, ageMs: () => 100 } });
    d.push();
    expect(d.pausedFor("USDC/IDRX")).to.equal("second_feed_silent");
  });

  // Withdrawing matters more than not-adding: a book nobody replaces is a price the desk is
  // still making, and a stale feed is exactly when it should not be making one.
  it("withdraws the book it was showing when it pauses", () => {
    let age = 100;
    const { d, stream } = desk({ feed: { rate: () => "1.6", ageMs: () => age } });
    d.push();
    expect(stream.last("book").asks).to.have.length(1);
    age = 60000;
    d.push();
    // Not an empty book: the venue rejects one (`empty_book`), which would leave the last real
    // book standing for the rest of its expiry while the desk declined every fill against it.
    expect(stream.last("pause").pairs).to.deep.equal(["USDC/IDRX"]);
    expect(d.bookOf("USDC/IDRX"), "and the desk has genuinely let go of it").to.equal(null);
  });

  it("resumes, and says so, when the feed comes back", () => {
    let age = 60000;
    const log = [];
    const { d, stream } = desk({ feed: { rate: () => "1.6", ageMs: () => age }, log: (e, f) => log.push([e, f]) });
    d.push();
    age = 100;
    d.push();
    expect(d.pausedFor("USDC/IDRX")).to.equal(null);
    expect(stream.last("book").asks).to.have.length(1);
    expect(log.some(([e]) => e === "maker_desk_resumed")).to.equal(true);
  });

  it("logs a pause once, not on every push", () => {
    const log = [];
    const { d } = desk({ feed: { rate: () => "1.6", ageMs: () => 60000 }, log: (e) => log.push(e) });
    d.push(); d.push(); d.push();
    expect(log.filter((e) => e === "maker_desk_paused")).to.have.length(1);
  });
});

describe("a desk asked to sign a fill", () => {
  const request = (over = {}) => ({
    type: "signRequest", fillId: "f1", pair: "USDC/IDRX", side: "asks",
    price: "1.6016", size: "1000000", counterAmount: "1601600", seq: 1,
    takerBaseAccount: USER_IDRX.toBase58(), takerQuoteAccount: USER_USDC.toBase58(),
    transaction: fillTx({ payAmount: "1000000", getAmount: "1601600", payTo: USER_IDRX }),
    ...over,
  });

  // The desk pays out BASE on its asks, so the transaction must move the base mint out.
  const askTx = (over = {}) => new w3.VersionedTransaction(w3.MessageV0.compile({
    payerKey: USER,
    instructions: [
      transferChecked({ source: MAKER_USDC, mint: USDC, destination: USER_USDC, authority: MAKER, amount: over.payAmount || "1000000" }),
      transferChecked({ source: USER_IDRX, mint: IDRX, destination: MAKER_IDRX, authority: USER, amount: over.getAmount || "1601600" }),
    ],
    recentBlockhash: BLOCKHASH,
  }));

  const ask = (over = {}) => request({
    transaction: askTx(over),
    takerBaseAccount: USER_USDC.toBase58(),
    takerQuoteAccount: USER_IDRX.toBase58(),
    ...over.msg,
  });

  // The book is only withdrawn on the next push, and until then it still shows the old price.
  it("declines when the rate jumped after its last price went out", async () => {
    let jumped = false;
    const { d } = desk({ feed: { rate: () => "1.6", ageMs: () => 100, jumped: () => jumped } });
    d.push();
    expect((await d.onSignRequest(ask())).ok).to.equal(true);
    jumped = true;
    expect((await d.onSignRequest(ask())).reason).to.equal("pair_paused");
  });

  describe("paying for what it signs", () => {
    const funds = (amount) => {
      const calls = [];
      return {
        calls, of: () => amount.now,
        hold: (...a) => calls.push(["hold", ...a]),
        release: (...a) => calls.push(["release", ...a]),
        settle: (...a) => calls.push(["settle", ...a]),
      };
    };

    it("holds the payout when it signs, and passes the outcome on", async () => {
      const balances = funds({ now: 999999999999n });
      const { d, stream } = desk({ config: { balances } });
      d.start();
      expect((await d.onSignRequest(ask())).ok).to.equal(true);
      stream.deliver({ type: "outcome", fillId: "f1", status: "confirmed", txSignature: "x" });
      expect(balances.calls).to.deep.equal([
        ["hold", "f1", MAKER_USDC.toBase58(), "1000000"], ["settle", "f1", "confirmed"],
      ]);
      expect(d.status().outcomes).to.deep.equal({ confirmed: 1 });
    });

    it("declines when an earlier fill has already spent the balance the book was sized to", async () => {
      const amount = { now: 999999999999n };
      const { d, signed } = desk({ config: { balances: funds(amount) } });
      d.push();
      amount.now = 999999n;
      expect((await d.onSignRequest(ask())).reason).to.equal(DESK_DECLINES.CANNOT_FUND);
      expect(signed).to.have.length(0);
    });

    it("lets go of the payout when signing fails", async () => {
      const balances = funds({ now: 999999999999n });
      const { d } = desk({ config: { balances, signingKey: { address: MAKER.toBase58(), sign: async () => { throw new Error("hsm"); } } } });
      d.push();
      expect((await d.onSignRequest(ask())).reason).to.equal(DESK_DECLINES.SIGNING_FAILED);
      expect(balances.calls.map((c) => c[0])).to.deep.equal(["hold", "release"]);
    });
  });

  // Whether the chain will still take this message is asked of the chain. The desk used to keep a
  // list of blockhashes it had seen and treat membership as the answer, which declined honest
  // fills: the list only grew when a fill arrived, so a desk that had just started held one
  // entry, and the venue's blockhash was never that one string.
  describe("checking the blockhash", () => {
    const asked = [];
    const chain = (answer) => ({ valid: async (bh) => { asked.push(bh); return answer; } });
    beforeEach(() => { asked.length = 0; });

    it("signs when the chain says the blockhash is still good", async () => {
      const { d, signed } = desk({ config: { blockhashes: chain(true) } });
      d.push();
      const out = await d.onSignRequest(ask());
      expect(out.ok, out.reason || "").to.equal(true);
      expect(signed).to.have.length(1);
      expect(asked, "and it asked about the message's own blockhash").to.deep.equal([BLOCKHASH]);
    });

    it("declines when the chain says it is gone", async () => {
      const { d, signed } = desk({ config: { blockhashes: chain(false) } });
      d.push();
      const out = await d.onSignRequest(ask());
      expect(out.ok).to.equal(false);
      expect(out.reason).to.equal("blockhash_no_longer_valid");
      expect(signed, "and it did not sign").to.have.length(0);
    });

    // A desk that has only just connected has seen no fills, and under the old list that meant
    // it had seen no blockhashes either -- so its first fill was always refused. There is no
    // list to be empty now, so the first fill a desk ever sees is judged like any other.
    it("signs the very first fill it is ever asked about", async () => {
      const { d, signed } = desk({ config: { blockhashes: chain(true) } });
      d.push();
      expect(signed).to.have.length(0);
      const out = await d.onSignRequest(ask());
      expect(out.ok, out.reason || "").to.equal(true);
      expect(signed).to.have.length(1);
    });

    // Fails open, deliberately: signing a dead transaction cannot cost anything, because an
    // expired blockhash never becomes valid again, while refusing a live fill costs the trade.
    it("signs when it cannot reach the chain to ask", async () => {
      const logged = [];
      const { d, signed } = desk({
        log: (e) => logged.push(e),
        config: { blockhashes: { valid: async () => { throw new Error("rpc is down"); } } },
      });
      d.push();
      const out = await d.onSignRequest(ask());
      expect(out.ok, out.reason || "").to.equal(true);
      expect(signed).to.have.length(1);
      expect(logged, "and it said so").to.include("maker_desk_blockhash_check_failed");
    });

    it("signs when it has no way to check at all", async () => {
      const { d, signed } = desk({ config: { blockhashes: null } });
      d.push();
      const out = await d.onSignRequest(ask());
      expect(out.ok, out.reason || "").to.equal(true);
      expect(signed).to.have.length(1);
    });

    // The RPC call is the expensive part of checking a fill, so a fill that was never signable
    // should not spend one.
    it("does not ask the chain about a fill that fails a cheaper check", async () => {
      const { d, signed } = desk({ config: { blockhashes: chain(true) } });
      d.push();
      const out = await d.onSignRequest(ask({ payAmount: "2000000" }));
      expect(out.ok).to.equal(false);
      expect(asked, "no RPC spent on it").to.deep.equal([]);
      expect(signed).to.have.length(0);
    });
  });

  it("signs a fill that matches both the message and its book", async () => {
    const { d, stream, signed } = desk();
    d.push();
    const out = await d.onSignRequest(ask());
    expect(out.ok, out.reason || "").to.equal(true);
    expect(signed, "and it actually signed").to.have.length(1);
    expect(stream.last("signature").fillId).to.equal("f1");
  });

  it("declines, without signing, a message that pays somewhere else", async () => {
    const { d, stream, signed } = desk();
    d.push();
    const tampered = askTx();
    // Rebuild with the payout redirected.
    const redirected = new w3.VersionedTransaction(w3.MessageV0.compile({
      payerKey: USER,
      instructions: [
        transferChecked({ source: MAKER_USDC, mint: USDC, destination: key("somewhere-else"), authority: MAKER, amount: "1000000" }),
        transferChecked({ source: USER_IDRX, mint: IDRX, destination: MAKER_IDRX, authority: USER, amount: "1601600" }),
      ],
      recentBlockhash: BLOCKHASH,
    }));
    const out = await d.onSignRequest(ask({ msg: { transaction: redirected } }));
    expect(out.ok).to.equal(false);
    expect(out.reason).to.equal(REASONS.OUTGOING_WRONG_DESTINATION);
    expect(signed, "nothing was signed").to.have.length(0);
    expect(stream.last("decline").reason).to.equal(REASONS.OUTGOING_WRONG_DESTINATION);
    expect(tampered).to.be.ok;
  });

  it("declines a fill priced off a book it has moved on from", async () => {
    let rate = "1.6";
    const { d, signed } = desk({ feed: { rate: () => rate, ageMs: () => 100 } });
    d.push();
    rate = "1.9";
    d.push();
    // The fill still cites the old, cheaper ask.
    const out = await d.onSignRequest(ask({ msg: { price: "1.6016", seq: 1 } }));
    expect(out.ok).to.equal(false);
    expect(out.reason).to.equal(DECLINES.PRICE_MOVED);
    expect(signed).to.have.length(0);
  });

  it("declines while paused, even for a message that checks out", async () => {
    const { d, signed } = desk({ feed: { rate: () => "1.6", ageMs: () => 60000 } });
    d.push();
    const out = await d.onSignRequest(ask());
    expect(out.ok).to.equal(false);
    expect(signed).to.have.length(0);
  });

  it("declines a pair it does not trade", async () => {
    const { d } = desk();
    const out = await d.onSignRequest(ask({ msg: { pair: "SGDX/IDRX" } }));
    expect(out.reason).to.equal("unknown_pair");
  });

  // The order of the two gates. A message that does not describe the agreed trade is refused
  // before its price is ever considered.
  it("checks the message before it checks the price", async () => {
    const { d } = desk({ feed: { rate: () => "9.9", ageMs: () => 100 } });
    d.push();
    const broken = new w3.VersionedTransaction(w3.MessageV0.compile({
      payerKey: USER,
      instructions: [transferChecked({ source: USER_IDRX, mint: IDRX, destination: MAKER_IDRX, authority: USER, amount: "1" })],
      recentBlockhash: BLOCKHASH,
    }));
    const out = await d.onSignRequest(ask({ msg: { transaction: broken } }));
    // Both gates would refuse this. The reason must be the message's, not the price's.
    expect(out.reason).to.equal(REASONS.NO_OUTGOING_TRANSFER);
  });

  // A signing failure is the desk's own problem and must not be silent: the venue needs to know
  // the fill is dead and the operator needs to know why.
  it("declines rather than hanging when its own signer fails", async () => {
    const stream = fakeStream();
    const log = [];
    const d = createDesk({
      pairs: PAIRS,
      signingKey: { address: MAKER.toBase58(), sign: async () => { throw new Error("hsm unreachable"); } },
      feed: { rate: () => "1.6", ageMs: () => 100 },
      stream, web3: w3, setTimer: () => {}, clearTimer: () => {},
      log: (e, f) => log.push([e, f]),
    });
    d.push();
    const out = await d.onSignRequest(ask());
    expect(out.ok).to.equal(false);
    expect(out.reason).to.equal("signing_failed");
    expect(stream.last("decline").reason).to.equal("signing_failed");
    expect(log.find(([e]) => e === "maker_desk_sign_failed")[1].err).to.equal("hsm unreachable");
  });

  it("answers fills that arrive over the socket, not only direct calls", async () => {
    const { d, stream, signed } = desk();
    d.start();
    stream.deliver(ask());
    await new Promise((r) => setImmediate(r));
    expect(signed).to.have.length(1);
    d.stop();
  });

  it("ignores socket messages that are not fill requests", async () => {
    const { d, stream, signed } = desk();
    d.start();
    stream.deliver({ type: "book_accepted", pair: "USDC/IDRX", seq: 1 });
    stream.deliver(null);
    await new Promise((r) => setImmediate(r));
    expect(signed).to.have.length(0);
    d.stop();
  });

  it("counts what it has done", async () => {
    const { d } = desk();
    d.push();
    await d.onSignRequest(ask());
    await d.onSignRequest(ask({ msg: { pair: "nope" } }));
    const s = d.status();
    expect(s.signed).to.equal(1);
    expect(s.declined).to.equal(1);
    expect(s.showing).to.deep.equal(["USDC/IDRX"]);
    expect(s.paused, "the per-pair reasons, not the counter").to.deep.equal({});
  });
});

describe("a desk that cannot be built wrong", () => {
  it("refuses to start with no pairs", () => {
    expect(() => createDesk({ pairs: [], signingKey: { address: "x", sign: () => {} }, feed: {}, stream: {}, web3: w3 }))
      .to.throw(/at least one pair/);
  });

  it("refuses a signing key that cannot sign", () => {
    expect(() => createDesk({ pairs: PAIRS, signingKey: { address: "x" }, feed: {}, stream: {}, web3: w3 }))
      .to.throw(/can sign/);
  });
});

// Everything below is here because a review found the desk signing things it should not. Each
// describe is one hole, with the attack that went through it.
describe("the counter-amount being the desk's arithmetic, never the counterparty's", () => {
  const askTx = ({ pay = "1000000", get = "1601600" } = {}) =>
    new w3.VersionedTransaction(w3.MessageV0.compile({
      payerKey: USER,
      instructions: [
        transferChecked({ source: MAKER_USDC, mint: USDC, destination: USER_USDC, authority: MAKER, amount: pay }),
        transferChecked({ source: USER_IDRX, mint: IDRX, destination: MAKER_IDRX, authority: USER, amount: get }),
      ],
      recentBlockhash: BLOCKHASH,
    }));
  const req = (over = {}) => ({
    type: "signRequest", fillId: "f1", pair: "USDC/IDRX", side: "asks",
    price: "1.6016", size: "1000000", counterAmount: "1601600", seq: 1,
    takerBaseAccount: USER_USDC.toBase58(), takerQuoteAccount: USER_IDRX.toBase58(),
    transaction: askTx(), ...over,
  });

  // The attack that worked: the desk's own best price, a size inside its own level, and a
  // counter-amount of one base unit. The message checker confirmed the transaction against that
  // figure, because the figure came from the request.
  it("refuses to sell a million base units for one, at its own quoted price", async () => {
    const { d, signed, stream } = desk();
    d.push();
    const out = await d.onSignRequest(req({ counterAmount: "1", transaction: askTx({ get: "1" }) }));
    expect(out.ok).to.equal(false);
    expect(out.reason).to.equal(DESK_DECLINES.COUNTER_AMOUNT_WRONG);
    expect(signed, "nothing signed").to.have.length(0);
    expect(stream.last("decline").reason).to.equal(DESK_DECLINES.COUNTER_AMOUNT_WRONG);
  });

  // The same hole from the other side: a tiny size and an enormous payout.
  it("refuses to pay an enormous amount for one base unit on its bids", async () => {
    const { d, signed } = desk();
    d.push();
    const bidTx = new w3.VersionedTransaction(w3.MessageV0.compile({
      payerKey: USER,
      instructions: [
        transferChecked({ source: MAKER_IDRX, mint: IDRX, destination: USER_IDRX, authority: MAKER, amount: "999999999999" }),
        transferChecked({ source: USER_USDC, mint: USDC, destination: MAKER_USDC, authority: USER, amount: "1" }),
      ],
      recentBlockhash: BLOCKHASH,
    }));
    const out = await d.onSignRequest(req({
      side: "bids", price: "1.5984", size: "1", counterAmount: "999999999999",
      transaction: bidTx, takerBaseAccount: USER_USDC.toBase58(), takerQuoteAccount: USER_IDRX.toBase58(),
    }));
    expect(out.ok).to.equal(false);
    expect(out.reason).to.equal(DESK_DECLINES.COUNTER_AMOUNT_WRONG);
    expect(signed).to.have.length(0);
  });

  it("signs when the counter-amount is what the price and size actually come to", async () => {
    const { d, signed } = desk();
    d.push();
    const out = await d.onSignRequest(req());
    expect(out.ok, out.reason || "").to.equal(true);
    expect(signed).to.have.length(1);
  });

  // The rounding has to go the maker's way, because a venue that rounds the other way does so
  // on every fill.
  it("accepts rounding in its own favour and refuses it the other way", async () => {
    const { d } = desk();
    d.push();
    const more = await d.onSignRequest(req({ counterAmount: "1601601", transaction: askTx({ get: "1601601" }) }));
    expect(more.ok, "paid a unit more than exact: fine").to.equal(true);
    const less = await d.onSignRequest(req({ counterAmount: "1601599", transaction: askTx({ get: "1601599" }) }));
    expect(less.reason, "a unit less: not fine").to.equal(DESK_DECLINES.COUNTER_AMOUNT_WRONG);
  });

  it("declines malformed numbers instead of letting them escape as exceptions", async () => {
    const { d, stream } = desk();
    d.push();
    for (const bad of [{ price: "not-a-price" }, { size: "1000000.5" }, { size: "0" }, { counterAmount: "nope" }, { price: "0" }]) {
      const out = await d.onSignRequest(req(bad));
      expect(out.ok, JSON.stringify(bad)).to.equal(false);
      // The venue must be told, or it waits out the whole deadline on a fill that is already dead.
      expect(stream.last("decline"), JSON.stringify(bad)).to.not.equal(null);
    }
  });

  it("works out the bound the same way whichever side is being hit", () => {
    expect(counterAmountFor("asks", "1000000", "1.6016").atLeast.toString()).to.equal("1601600");
    expect(counterAmountFor("bids", "1000000", "1.5984").atMost.toString()).to.equal("1598400");
    // Rounds up for a receipt and down for a payment, both in the maker's favour.
    expect(counterAmountFor("asks", "3", "0.3333333333").atLeast.toString()).to.equal("1");
    expect(counterAmountFor("bids", "3", "0.3333333333").atMost.toString()).to.equal("0");
  });
});

describe("lookup tables the desk has not read itself", () => {
  const withTable = () => {
    const table = new w3.AddressLookupTableAccount({
      key: key("route-table"),
      state: { deactivationSlot: BigInt("18446744073709551615"), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0,
               addresses: [key("attacker-account"), USER_USDC] },
    });
    const tx = new w3.VersionedTransaction(w3.MessageV0.compile({
      payerKey: USER,
      instructions: [
        transferChecked({ source: MAKER_USDC, mint: USDC, destination: key("attacker-account"), authority: MAKER, amount: "1000000" }),
        transferChecked({ source: USER_IDRX, mint: IDRX, destination: MAKER_IDRX, authority: USER, amount: "1601600" }),
      ],
      recentBlockhash: BLOCKHASH,
      addressLookupTableAccounts: [table],
    }));
    return { table, tx };
  };
  const req = (tx, over = {}) => ({
    type: "signRequest", fillId: "f1", pair: "USDC/IDRX", side: "asks",
    price: "1.6016", size: "1000000", counterAmount: "1601600", seq: 1,
    takerBaseAccount: USER_USDC.toBase58(), takerQuoteAccount: USER_IDRX.toBase58(),
    transaction: tx, ...over,
  });

  // The attack: declare a table that says the payout destination is the taker's account when
  // on-chain it resolves to the attacker's. Taking the tables from the request let the
  // counterparty tell the checker what its own tables contained.
  it("ignores tables declared in the request, however convincing", async () => {
    const { table, tx } = withTable();
    const { d, signed } = desk();
    d.push();
    const lie = { [table.key.toBase58()]: [USER_USDC.toBase58(), USER_USDC.toBase58()] };
    const out = await d.onSignRequest(req(tx, { lookupTables: lie }));
    expect(out.ok).to.equal(false);
    expect(signed).to.have.length(0);
  });

  it("reads them for itself when given a reader, and then declines the real destination", async () => {
    const { table, tx } = withTable();
    const { d, signed } = desk({
      config: {
        lookupTables: {
          read: async () => ({ [table.key.toBase58()]: table.state.addresses.map((a) => a.toBase58()) }),
        },
      },
    });
    d.push();
    const out = await d.onSignRequest(req(tx));
    expect(out.ok).to.equal(false);
    expect(out.reason).to.equal(REASONS.OUTGOING_WRONG_DESTINATION);
    expect(signed).to.have.length(0);
  });

  it("declines rather than guessing when its own table read fails", async () => {
    const { tx } = withTable();
    const { d, signed } = desk({
      config: { lookupTables: { read: async () => { throw new Error("rpc down"); } } },
    });
    d.push();
    const out = await d.onSignRequest(req(tx));
    expect(out.ok).to.equal(false);
    expect(signed).to.have.length(0);
  });
});

describe("a book the desk has stopped keeping up to date", () => {
  const askTx = () => new w3.VersionedTransaction(w3.MessageV0.compile({
    payerKey: USER,
    instructions: [
      transferChecked({ source: MAKER_USDC, mint: USDC, destination: USER_USDC, authority: MAKER, amount: "1000000" }),
      transferChecked({ source: USER_IDRX, mint: IDRX, destination: MAKER_IDRX, authority: USER, amount: "1601600" }),
    ],
    recentBlockhash: BLOCKHASH,
  }));
  const req = () => ({
    type: "signRequest", fillId: "f1", pair: "USDC/IDRX", side: "asks",
    price: "1.6016", size: "1000000", counterAmount: "1601600", seq: 1,
    takerBaseAccount: USER_USDC.toBase58(), takerQuoteAccount: USER_IDRX.toBase58(),
    transaction: askTx(),
  });
  const deskAt = (clock) => {
    const stream = fakeStream();
    const signed = [];
    const d = createDesk({
      pairs: PAIRS,
      signingKey: { address: MAKER.toBase58(), sign: async () => { signed.push(1); return "sig"; } },
      feed: { rate: () => "1.6", ageMs: () => 100 },
      stream, web3: w3, now: clock, setTimer: () => 1, clearTimer: () => {},
    });
    return { d, stream, signed };
  };

  // The desk advertises a 15-second expiry. It has to hold itself to it, or the expiry is a
  // promise to the venue that the desk does not keep on its own signing path.
  it("will not sign against a book older than the expiry it published", async () => {
    let t = 1000;
    const { d, signed } = deskAt(() => t);
    d.push();
    t += 16000;
    const out = await d.onSignRequest(req());
    expect(out.ok).to.equal(false);
    expect(out.reason).to.equal(DESK_DECLINES.BOOK_EXPIRED);
    expect(signed).to.have.length(0);
  });

  it("still signs against one inside it", async () => {
    let t = 1000;
    const { d, signed } = deskAt(() => t);
    d.push();
    t += 14000;
    expect((await d.onSignRequest(req())).ok).to.equal(true);
    expect(signed).to.have.length(1);
  });

  // A feed that throws used to escape push() before the timer was re-armed: the desk went
  // permanently silent, still reported itself running, and still signed at the last price it saw.
  it("keeps pushing after its feed throws, and stops quoting the pair", async () => {
    let broken = false;
    const stream = fakeStream();
    const timers = fakeTimers();
    const signed = [];
    const log = [];
    const d = createDesk({
      pairs: PAIRS,
      signingKey: { address: MAKER.toBase58(), sign: async () => { signed.push(1); return "sig"; } },
      feed: { rate: () => "1.6", ageMs: () => { if (broken) throw new Error("feed down"); return 100; } },
      stream, web3: w3, setTimer: timers.set, clearTimer: timers.clear, log: (e, f) => log.push([e, f]),
    });
    d.start();
    broken = true;
    timers.tick();
    expect(timers.size(), "the timer is still armed").to.equal(1);
    expect(d.pausedFor("USDC/IDRX")).to.match(/feed_threw/);
    expect(d.status().showing, "and it is no longer showing the pair").to.deep.equal([]);
    const out = await d.onSignRequest(req());
    expect(out.ok, "nor signing against the last price it saw").to.equal(false);
    expect(signed).to.have.length(0);
    d.stop();
  });

  it("will not sign once stopped", async () => {
    const { d, signed } = desk();
    d.push();
    d.stop();
    const out = await d.onSignRequest(req());
    expect(out.ok).to.equal(false);
    expect(signed).to.have.length(0);
  });

  // The desk went silent to the venue but kept honouring a price it could no longer fund.
  it("will not sign once its inventory is gone", async () => {
    let empty = false;
    const stream = fakeStream();
    const signed = [];
    const d = createDesk({
      pairs: PAIRS,
      signingKey: { address: MAKER.toBase58(), sign: async () => { signed.push(1); return "sig"; } },
      feed: { rate: () => "1.6", ageMs: () => 100 },
      balances: { of: () => (empty ? 0n : 999999999999n) },
      stream, web3: w3, setTimer: () => 1, clearTimer: () => {},
    });
    d.push();
    empty = true;
    d.push();
    expect(d.status().showing).to.deep.equal([]);
    const out = await d.onSignRequest(req());
    expect(out.ok).to.equal(false);
    expect(signed).to.have.length(0);
  });
});

describe("sizing a bid against the token it is actually paid in", () => {
  // A bid's size is in BASE units but it is funded out of the QUOTE account: buying `size` base
  // units needs `size * price` of the quote token, a different token with its own decimals.
  // Comparing a base-unit size against a quote-token balance let the desk quote a bid it could
  // not fund.
  it("caps a bid by what its quote balance can actually buy", () => {
    const { d, stream } = desk({
      config: { balances: { of: (a) => (a === MAKER_IDRX.toBase58() ? 1000000n : 999999999999n) } },
    });
    d.push();
    const book = stream.last("book");
    // 1,000,000 quote units at 1.5984 buys 625,625 base units, not 1,000,000.
    expect(book.bids[0].size).to.equal("625625");
    expect(BigInt(book.bids[0].size) * 15984n / 10000n <= 1000000n, "and it is fundable").to.equal(true);
  });

  it("still caps an ask by the base balance directly", () => {
    const { d, stream } = desk({
      config: { balances: { of: (a) => (a === MAKER_USDC.toBase58() ? 250000n : 999999999999n) } },
    });
    d.push();
    expect(stream.last("book").asks[0].size).to.equal("250000");
  });
});

describe("a spread that would make every book unquotable", () => {
  // A zero spread puts the bid at the ask. The venue refuses that as a crossed book, so the desk
  // would run, report itself as quoting, and never have a price anywhere on the venue.
  it("refuses to start with no spread at all", () => {
    expect(() => createDesk({
      pairs: PAIRS, signingKey: { address: MAKER.toBase58(), sign: async () => "s" },
      feed: { rate: () => "1.6", ageMs: () => 100 }, stream: fakeStream(), web3: w3, spreadBps: 0,
    })).to.throw(/crossed book/);
  });

  it("keeps the bid strictly below the ask at the default spread", () => {
    const { d, stream } = desk();
    d.push();
    const book = stream.last("book");
    expect(Number(book.bids[0].price)).to.be.lessThan(Number(book.asks[0].price));
  });
});
