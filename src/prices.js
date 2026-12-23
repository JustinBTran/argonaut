// Moving a price between the way a person writes it and the way the venue does.
"use strict";

/**
 * Move a decimal string's point, exactly.
 *
 * String work rather than arithmetic because the input is a decimal the operator wrote and the
 * output is a price: a float would round a rate that was exact when it arrived, and the venue
 * and this desk each compute the counter-amount from it independently and must agree to the
 * base unit.
 */
function shiftDecimal(value, places) {
  const text = String(value).trim();
  const neg = text.startsWith("-");
  const body = neg ? text.slice(1) : text;
  if (!/^\d*\.?\d*$/.test(body) || body === "" || body === ".") {
    throw new Error(`not a decimal number: "${value}"`);
  }
  const [whole = "", frac = ""] = body.split(".");
  const digits = whole + frac;
  // Where the point sits now, counted from the left of `digits`, then moved.
  let point = whole.length + places;
  let out = digits;
  if (point <= 0) out = "0".repeat(1 - point) + digits, point += 1 - point;
  if (point > out.length) out += "0".repeat(point - out.length);
  const left = out.slice(0, point).replace(/^0+(?=\d)/, "");
  const right = out.slice(point).replace(/0+$/, "");
  return (neg ? "-" : "") + (right ? `${left}.${right}` : left);
}

/**
 * The feed's rates in the venue's price convention.
 *
 * A reference feed serves rates the way a person reads them -- 16,000 IDRX per USDC -- and the
 * venue's prices are quote BASE UNITS per one base BASE UNIT, which is a different number
 * whenever the two tokens differ in decimals. The factor is 10^(quote decimals - base decimals).
 *
 * The desk used to publish the feed's number unchanged, which is correct ONLY when the decimals
 * match. Every token Hoyena lists has 6 except IDRX, which has 2, so the omission was
 * invisible on USDC/XSGD and every other pair that was ever tested, and would have been a factor
 * of 10,000 on the first IDRX pair. The venue refuses a leg far above its reference, so the
 * error would have shown as a desk whose every quote was thrown away -- but on the other side of
 * the book it is the maker's own inventory that is overpaid, and no check the desk makes could
 * have caught it: a last look re-reads the same feed that produced the quote.
 */
function venuePrices(feed, pairs, { log: say = () => {} } = {}) {
  const factors = new Map();
  for (const p of pairs) {
    const places = p.quoteDecimals - p.baseDecimals;
    factors.set(p.pair, places);
    say("maker_desk_price_factor", {
      pair: p.pair, baseDecimals: p.baseDecimals, quoteDecimals: p.quoteDecimals,
      // Spelled out, because this is the number that silently destroys a book when it is wrong,
      // and an operator who sees `1` on a pair they expected to scale has been told something.
      factor: `10^${places}`,
    });
  }
  return {
    refresh: feed.refresh,
    ageMs: feed.ageMs,
    rate: (pair) => {
      const raw = feed.rate(pair);
      if (raw === null) return null;
      const places = factors.get(pair);
      return places === undefined ? raw : shiftDecimal(raw, places);
    },
  };
}

module.exports = { shiftDecimal, venuePrices };
