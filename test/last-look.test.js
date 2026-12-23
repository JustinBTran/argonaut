// The maker's own last look. The point of every test here is that the maker's CURRENT book
// decides, never the book the fill claims to be based on.
const { expect } = require("chai");
const { lastLook, DECLINES } = require("../src/last-look");

const book = (over = {}) => ({
  seq: 42,
  bids: [{ price: "1.6", size: "1000000" }],
  asks: [{ price: "1.62", size: "1000000" }],
  ...over,
});

const fill = (over = {}) => ({ pair: "USDC/IDRX", side: "asks", price: "1.62", size: "500000", seq: 42, ...over });

describe("a maker deciding whether it still wants the fill", () => {
  it("accepts a fill at the price it is showing", () => {
    const out = lastLook(fill(), book());
    expect(out.ok, out.reason || "").to.equal(true);
    expect(out.detail.seqMatched).to.equal(true);
  });

  // The rule the whole thing exists for.
  it("declines a fill priced off a book it has already superseded", () => {
    // The fill cites seq 41 at the old price; the maker has moved to 42 at a worse one for the
    // taker. Honouring it because the fill says 41 would make every book ever published
    // permanently live.
    const out = lastLook(fill({ seq: 41, price: "1.55" }), book({ seq: 42, asks: [{ price: "1.62", size: "1000000" }] }));
    expect(out.ok).to.equal(false);
    expect(out.reason).to.equal(DECLINES.PRICE_MOVED);
    expect(out.detail.bookSeq).to.equal(42);
    expect(out.detail.fillSeq).to.equal(41);
  });

  it("accepts a fill citing an older book when the price is still good", () => {
    // A stale seq is not itself a reason to decline: what matters is the price, and the maker's
    // new book is at least as good for it.
    const out = lastLook(fill({ seq: 41, price: "1.62" }), book({ seq: 42, asks: [{ price: "1.62", size: "1000000" }] }));
    expect(out.ok, out.reason || "").to.equal(true);
    expect(out.detail.seqMatched, "and the mismatch is recorded").to.equal(false);
  });

  it("declines when it is showing nothing for the pair", () => {
    expect(lastLook(fill(), null).reason).to.equal(DECLINES.NO_BOOK);
    expect(lastLook(fill(), book({ asks: [] })).reason).to.equal(DECLINES.NO_BOOK);
  });

  it("declines while the pair is paused", () => {
    expect(lastLook(fill(), book({ paused: true })).reason).to.equal(DECLINES.PAIR_PAUSED);
  });

  it("declines a side that is not a side", () => {
    expect(lastLook(fill({ side: "middle" }), book()).reason).to.equal(DECLINES.WRONG_SIDE);
  });
});

// Getting this backwards would accept exactly the fills a tolerance exists to refuse, so each
// direction is asserted on its own.
describe("which way is worse, per side", () => {
  it("on its asks, the maker is selling, so receiving less is worse", () => {
    const b = book({ asks: [{ price: "1.62", size: "1000000" }] });
    expect(lastLook(fill({ side: "asks", price: "1.70" }), b).ok, "paid more than asked: fine").to.equal(true);
    const less = lastLook(fill({ side: "asks", price: "1.50" }), b);
    expect(less.ok, "paid less than asked: not fine").to.equal(false);
    expect(less.reason).to.equal(DECLINES.PRICE_MOVED);
  });

  it("on its bids, the maker is buying, so paying more is worse", () => {
    const b = book({ bids: [{ price: "1.6", size: "1000000" }] });
    expect(lastLook(fill({ side: "bids", price: "1.50" }), b).ok, "paid less than bid: fine").to.equal(true);
    const more = lastLook(fill({ side: "bids", price: "1.70" }), b);
    expect(more.ok, "paid more than bid: not fine").to.equal(false);
    expect(more.reason).to.equal(DECLINES.PRICE_MOVED);
  });
});

describe("the tolerance itself", () => {
  it("accepts a move inside it and declines one outside", () => {
    const b = book({ asks: [{ price: "1.62", size: "1000000" }] });
    // 1.62 -> 1.6191 is about 5.5 bps worse.
    expect(lastLook(fill({ price: "1.6191" }), b, { toleranceBps: 10 }).ok).to.equal(true);
    expect(lastLook(fill({ price: "1.6191" }), b, { toleranceBps: 5 }).ok).to.equal(false);
  });

  it("with no tolerance, accepts only the published price or better", () => {
    const b = book({ asks: [{ price: "1.62", size: "1000000" }] });
    expect(lastLook(fill({ price: "1.62" }), b, { toleranceBps: 0 }).ok).to.equal(true);
    expect(lastLook(fill({ price: "1.63" }), b, { toleranceBps: 0 }).ok, "better is still fine").to.equal(true);
    expect(lastLook(fill({ price: "1.6199" }), b, { toleranceBps: 0 }).ok).to.equal(false);
  });

  it("reports how far off it was, in basis points", () => {
    const out = lastLook(fill({ price: "1.50" }), book(), { toleranceBps: 5 });
    expect(out.detail.offBps).to.be.greaterThan(5);
    expect(out.detail.bestPrice).to.equal("1.62");
    expect(out.detail.askedPrice).to.equal("1.50");
  });

  it("compares without ever touching a float", () => {
    // Prices a double could not hold apart.
    const b = book({ asks: [{ price: "1.620000000000000001", size: "1000000" }] });
    expect(lastLook(fill({ price: "1.620000000000000001" }), b, { toleranceBps: 0 }).ok).to.equal(true);
  });
});

describe("size", () => {
  it("accepts a fill up to the level it is taking", () => {
    expect(lastLook(fill({ size: "1000000" }), book()).ok).to.equal(true);
  });

  // A fill larger than the best level reaches into prices the maker did not quote for that size.
  it("declines a fill larger than that level, rather than filling it at that price", () => {
    const out = lastLook(fill({ size: "1000001" }), book());
    expect(out.reason).to.equal(DECLINES.SIZE_EXCEEDS_BOOK);
    expect(out.detail).to.deep.equal({ have: "1000000", want: "1000001" });
  });
});

// A bug worth a test of its own, because it would come back the moment anyone reached for a
// division to compute basis points. Dividing truncates, so a price fractionally worse than the
// published one reported "0 bps off" and was accepted even at a tolerance of zero -- handing over
// up to a basis point on every fill, always in the taker's favour and never the maker's.
describe("the basis-point comparison not quietly rounding in the taker's favour", () => {
  const b = () => ({ seq: 1, asks: [{ price: "1.62", size: "1000000" }], bids: [{ price: "1.6", size: "1000000" }] });
  const ask = (price) => ({ pair: "USDC/IDRX", side: "asks", price, size: "1", seq: 1 });

  it("declines a sub-basis-point worsening at zero tolerance", () => {
    const out = lastLook(ask("1.6199"), b(), { toleranceBps: 0 });
    expect(out.ok, "0.6 bps worse is still worse").to.equal(false);
    expect(out.reason).to.equal(DECLINES.PRICE_MOVED);
  });

  it("never reports a real move as zero basis points", () => {
    for (const price of ["1.6199", "1.61999", "1.619999"]) {
      const out = lastLook(ask(price), b(), { toleranceBps: 0 });
      expect(out.detail.offBps, `${price} reported as 0 bps`).to.be.greaterThan(0);
    }
  });

  it("still accepts the published price itself at zero tolerance", () => {
    expect(lastLook(ask("1.62"), b(), { toleranceBps: 0 }).ok).to.equal(true);
  });

  it("holds the line exactly at the tolerance, on both sides of it", () => {
    // 1.62 -> 1.6191 is 1000000/180000 ... exactly 5.5556 bps worse. A tolerance of 5 must
    // decline it and a tolerance of 6 must accept it; truncation made both accept.
    expect(lastLook(ask("1.6191"), b(), { toleranceBps: 5 }).ok).to.equal(false);
    expect(lastLook(ask("1.6191"), b(), { toleranceBps: 6 }).ok).to.equal(true);
  });
});
