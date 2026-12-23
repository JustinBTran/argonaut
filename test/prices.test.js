// Turning a reference feed's rates into the venue's price convention.
//
// A feed serves rates the way a person reads them -- 16,000 IDRX per USDC. The venue's prices are
// quote BASE UNITS per one base BASE UNIT, which is a different number whenever the two tokens
// differ in decimals, by a factor of 10^(quote decimals - base decimals).
//
// The desk published the feed's number unchanged, which is right only when the decimals match.
// Every token Hoyena lists has 6 except IDRX, which has 2 -- so the omission was invisible
// on every pair that was ever tested, and would have been a factor of 10,000 on the first IDRX
// pair. These tests are therefore written around pairs whose decimals DIFFER, because a test on
// equal decimals cannot tell a converting desk from one that does not convert at all.
const { expect } = require("chai");

const { venuePrices, shiftDecimal } = require("../src/prices");

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const IDRX = "idrxZcP8xiKkYk6XGD4uz1dxEYCWSgKDHqgjsBbwDur";
const XSGD = "71S9cppWipeUEQDFngYwxjoxB6Sz1MUqX72byLsVYJqy";

const pair = (over = {}) => ({
  pair: "USDC/IDRX", baseMint: USDC, quoteMint: IDRX,
  baseDecimals: 6, quoteDecimals: 2, ...over,
});

const feedOf = (rates) => ({
  refresh: async () => {},
  ageMs: () => 100,
  rate: (p) => (p in rates ? rates[p] : null),
});

describe("moving a decimal point exactly", () => {
  it("moves it, without going through a float", () => {
    expect(shiftDecimal("16000", -4)).to.equal("1.6");
    expect(shiftDecimal("1.6", 4)).to.equal("16000");
    expect(shiftDecimal("0.000048", 4)).to.equal("0.48");
    expect(shiftDecimal("100", -5)).to.equal("0.001");
  });

  it("leaves a rate alone when there is nowhere to move it", () => {
    expect(shiftDecimal("0.76794889", 0)).to.equal("0.76794889");
    expect(shiftDecimal("7", 0)).to.equal("7");
  });

  // The reason this is string work. 0.1 + 0.2 is the usual demonstration; here the risk is a
  // rate with more significant digits than a double carries, silently rounded on the way through.
  it("keeps every digit of a long rate", () => {
    expect(shiftDecimal("1.234567890123456789", 0)).to.equal("1.234567890123456789");
    expect(shiftDecimal("1.234567890123456789", 2)).to.equal("123.4567890123456789");
  });

  it("refuses something that is not a number rather than returning a wrong one", () => {
    for (const bad of ["", ".", "1.2.3", "sixteen thousand", "1e4"]) {
      expect(() => shiftDecimal(bad, 0), `"${bad}"`).to.throw(/not a decimal number/);
    }
  });
});

describe("a feed in the venue's convention", () => {
  it("converts a human rate to base units per base unit", () => {
    const feed = venuePrices(feedOf({ "USDC/IDRX": "16000" }), [pair()], { log: () => {} });
    // 1 USDC is 1,000,000 base units; 16,000 IDRX is 1,600,000. So 1.6.
    expect(feed.rate("USDC/IDRX")).to.equal("1.6");
  });

  // The case that hid the bug. Both 6 decimals, so the factor is 1 and conversion is a no-op --
  // which is exactly why the desk appeared to work.
  it("leaves an equal-decimals pair untouched", () => {
    const p = pair({ pair: "XSGD/USDC", baseMint: XSGD, quoteMint: USDC, baseDecimals: 6, quoteDecimals: 6 });
    const feed = venuePrices(feedOf({ "XSGD/USDC": "0.76794889" }), [p], { log: () => {} });
    expect(feed.rate("XSGD/USDC")).to.equal("0.76794889");
  });

  it("converts the other way when the base has fewer decimals than the quote", () => {
    const p = pair({ pair: "IDRX/XSGD", baseMint: IDRX, quoteMint: XSGD, baseDecimals: 2, quoteDecimals: 6 });
    const feed = venuePrices(feedOf({ "IDRX/XSGD": "0.000048" }), [p], { log: () => {} });
    expect(feed.rate("IDRX/XSGD")).to.equal("0.48");
  });

  it("passes a missing rate through as missing, rather than converting a null", () => {
    const feed = venuePrices(feedOf({}), [pair()], { log: () => {} });
    expect(feed.rate("USDC/IDRX")).to.equal(null);
  });

  it("leaves a pair it was not told about alone", () => {
    const feed = venuePrices(feedOf({ "MYRC/USDC": "0.21" }), [pair()], { log: () => {} });
    expect(feed.rate("MYRC/USDC")).to.equal("0.21");
  });

  it("keeps the feed's own refresh and age", async () => {
    const feed = venuePrices(feedOf({ "USDC/IDRX": "16000" }), [pair()], { log: () => {} });
    expect(feed.ageMs("USDC/IDRX")).to.equal(100);
    await feed.refresh();
  });

  // Two feeds are compared against each other for divergence, and that comparison is a ratio, so
  // scaling both by the same factor must not change it.
  it("scales two feeds alike, so a divergence check still reads the same", () => {
    const a = venuePrices(feedOf({ "USDC/IDRX": "16000" }), [pair()], { log: () => {} });
    const b = venuePrices(feedOf({ "USDC/IDRX": "16160" }), [pair()], { log: () => {} });
    const ratio = Number(b.rate("USDC/IDRX")) / Number(a.rate("USDC/IDRX"));
    expect(ratio).to.be.closeTo(16160 / 16000, 1e-12);
  });

  it("says what factor it applied to each pair, including when that factor is one", () => {
    const said = [];
    venuePrices(feedOf({}), [
      pair(),
      pair({ pair: "XSGD/USDC", baseMint: XSGD, quoteMint: USDC, baseDecimals: 6, quoteDecimals: 6 }),
    ], { log: (e, f) => said.push([e, f.pair, f.factor]) });
    expect(said).to.deep.equal([
      ["maker_desk_price_factor", "USDC/IDRX", "10^-4"],
      ["maker_desk_price_factor", "XSGD/USDC", "10^0"],
    ]);
  });
});
