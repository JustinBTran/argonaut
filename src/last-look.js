// The maker's own last look: is this fill still a price I would make?
//
// Separate from validate.js on purpose. That file asks "does this message do what was agreed" --
// a question about bytes, answerable offline, the same for every maker. This one asks "do I still
// want the trade" -- a question about the maker's own book and its own tolerance, and the answer
// changes second by second.
//
// The rule that matters: the fill is checked against the book the maker is showing NOW, not the
// book the fill cites. A fill arriving with `seq: 41` when the maker has moved on to 42 is a fill
// at a price the maker has withdrawn, and honouring it because the fill says 41 would make every
// book the maker ever published permanently live.
"use strict";

const DECLINES = {
  NO_BOOK: "no_book_for_that_pair",
  PRICE_MOVED: "price_moved",
  SIZE_EXCEEDS_BOOK: "size_exceeds_book",
  PAIR_PAUSED: "pair_paused",
  WRONG_SIDE: "no_such_side",
};

class LookResult {
  constructor(ok, reason = null, detail = null) {
    this.ok = ok;
    this.reason = reason;
    this.detail = detail;
  }
  static accept(detail = null) { return new LookResult(true, null, detail); }
  static decline(reason, detail = null) { return new LookResult(false, reason, detail); }
}

/** Scaled-integer arithmetic, so a tolerance comparison never touches a float. */
const scaled = (decimal) => {
  const s = String(decimal).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`not a decimal number: ${JSON.stringify(decimal)}`);
  const [whole, frac = ""] = s.split(".");
  if (frac.length > 18) throw new Error("more than 18 decimal places");
  return BigInt(whole + frac.padEnd(18, "0"));
};

/**
 * Should the maker sign this fill, given what it is showing right now?
 *
 *   fill     { pair, side, price, size, seq }
 *            `side` is the side of the maker's book being hit: "bids" if the maker is buying the
 *            base token, "asks" if it is selling. `price` is a decimal string in the same
 *            convention the book uses. `seq` is what the fill claims, and is reported rather
 *            than trusted.
 *   book     what the maker is showing now: { seq, bids: [{price, size}], asks: [...] } with
 *            prices as decimal strings, or null if it is showing nothing.
 *   opts     toleranceBps  how far from its own best price the maker will still fill. 0 means
 *                          exactly the published price and nothing else.
 */
function lastLook(fill, book, { toleranceBps = 5 } = {}) {
  if (!book) return LookResult.decline(DECLINES.NO_BOOK, fill && fill.pair);
  if (book.paused) return LookResult.decline(DECLINES.PAIR_PAUSED, fill.pair);

  const side = fill.side === "bids" || fill.side === "asks" ? fill.side : null;
  if (!side) return LookResult.decline(DECLINES.WRONG_SIDE, String(fill.side));
  const levels = book[side] || [];
  if (!levels.length) return LookResult.decline(DECLINES.NO_BOOK, `${fill.pair} ${side}`);

  const best = scaled(levels[0].price);
  const asked = scaled(fill.price);
  const tolerance = BigInt(Math.round(Number(toleranceBps)));

  // Which direction is worse depends on the side, and getting this backwards would accept
  // exactly the fills a tolerance exists to refuse. On its BIDS the maker is buying, so paying
  // MORE than its best bid is worse for it. On its ASKS it is selling, so receiving LESS than
  // its best ask is worse.
  const worseBy = side === "bids" ? asked - best : best - asked;
  if (worseBy > 0n) {
    // Cross-multiplied rather than divided. Dividing to get basis points truncated, so at a
    // tolerance of zero a price 0.6 bps worse came out as "0 bps off" and was accepted -- giving
    // away up to a basis point on every fill, always in the taker's favour. This form is exact:
    // at zero tolerance, any worsening at all declines.
    const tooFar = worseBy * 10000n > tolerance * best;
    // Reported with the division rounded UP, so a real move is never shown as 0 bps.
    const offBps = (worseBy * 10000n + best - 1n) / best;
    if (tooFar) {
      return LookResult.decline(DECLINES.PRICE_MOVED, {
        bookSeq: book.seq ?? null,
        fillSeq: fill.seq ?? null,
        bestPrice: levels[0].price,
        askedPrice: String(fill.price),
        offBps: Number(offBps),
        toleranceBps: Number(tolerance),
      });
    }
  }

  // Size against the level the fill is actually taking, not the whole side: a fill larger than
  // the best level is reaching into prices the maker did not quote for that size.
  const have = BigInt(levels[0].size);
  const want = BigInt(fill.size);
  if (want > have) {
    return LookResult.decline(DECLINES.SIZE_EXCEEDS_BOOK, { have: have.toString(), want: want.toString() });
  }

  return LookResult.accept({
    bookSeq: book.seq ?? null,
    fillSeq: fill.seq ?? null,
    // Reported so a maker's own logs show when it filled against a book newer than the one the
    // fill cited -- which is allowed, and is not the same as filling against the old one.
    seqMatched: (book.seq ?? null) === (fill.seq ?? null),
    bestPrice: levels[0].price,
  });
}

module.exports = { lastLook, LookResult, DECLINES, scaled };
