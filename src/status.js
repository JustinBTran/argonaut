// What the bot is doing, in the words its page shows.
//
// Nothing here is an input to a decision, and nothing secret passes through: raw error text stays in
// the log, because it can carry a rate source's address with a key in it.
"use strict";

const { shiftDecimal } = require("./prices");

const KEEP_SWAPS = 50;
// The desk sends a price every two seconds, so a refusal older than this has been superseded.
const REJECTION_MS = 6000;

const PAUSES = [
  [/^rate_jumped$/, "The rate moved suddenly. Quoting starts again once it has held steady for 5 minutes."],
  [/^(no_feed|no_rate|feed_stale_)/, "Your rate source has not given a recent rate."],
  [/^second_feed_silent$/, "Your second rate source has not given a recent rate."],
  [/^feeds_disagree/, "Your two rate sources are too far apart."],
  [/^nothing_to_quote$/, "There is nothing in the wallet to trade with."],
  [/^(feed|price)_threw/, "The rate could not be used. The log says why."],
];

const DECLINES = {
  price_moved: "The price had moved",
  size_exceeds_book: "Larger than the size you offer",
  pair_paused: "Quoting was paused",
  no_book_for_that_pair: "No current price",
  book_expired: "No current price",
  no_such_side: "You do not trade that side",
  unknown_pair: "Not a pair you trade",
  wrong_chain: "Not a chain you trade on",
  balance_too_low: "Not enough balance",
  blockhash_no_longer_valid: "The request had expired",
  signing_failed: "The bot could not sign",
  unreadable_request: "The request could not be read",
  counter_amount_does_not_match_price_and_size: "The amounts did not match the price",
};
const NOT_AS_AGREED = "The transaction was not the swap agreed";

const OUTCOMES = {
  confirmed: ["filled", null],
  reverted: ["failed", "It failed on Solana, so nothing moved"],
  dropped: ["failed", "It never reached Solana, so nothing moved"],
  expired: ["failed", "It ran out of time"],
  maker_declined: ["declined", null],
};

/** Base units as whole tokens, or null for anything that is not a sane amount. */
const tokens = (amount, decimals) => (/^\d{1,30}$/.test(String(amount)) ? shiftDecimal(amount, -decimals) : null);

function createStatus({ config, dryRun = false, now = Date.now }) {
  const pairs = new Map(config.pairs.map((p) => [p.pair, p]));
  const rejected = new Map();
  const swaps = [];
  const startedAt = now();
  let refusal = null;
  let stopped = false;
  let parts = null;

  function swap(f, state, why) {
    const p = pairs.get(f.pair);
    const sideKnown = f.side === "asks" || f.side === "bids";
    swaps.unshift({
      id: String(f.fillId).slice(0, 100), at: now(), state, why, tx: null,
      side: p && sideKnown ? { asks: "sell", bids: "buy" }[f.side] : null,
      base: p && { symbol: p.base, amount: tokens(f.size, p.baseDecimals) },
      quote: p && { symbol: p.quote, amount: tokens(f.counterAmount, p.quoteDecimals) },
    });
    swaps.length = Math.min(swaps.length, KEEP_SWAPS);
  }

  const notes = {
    maker_desk_connected: () => { refusal = null; },
    maker_desk_refused: (f) => { refusal = String(f.message || f.code || "no reason given").slice(0, 200); },
    maker_desk_book_rejected: (f) => {
      rejected.set(f.pair || null, { at: now(), why: String(f.message || f.code || "no reason given").slice(0, 200) });
    },
    maker_desk_stopped: () => { stopped = true; },
    maker_desk_signed: (f) => swap(f, "signed", null),
    maker_desk_declined: (f) => swap(f, "declined", Object.hasOwn(DECLINES, f.reason) ? DECLINES[f.reason] : NOT_AS_AGREED),
    maker_desk_outcome: (f) => {
      const s = swaps.find((x) => x.id === String(f.fillId) && x.state === "signed");
      if (!s || !Object.hasOwn(OUTCOMES, f.status)) return;
      [s.state, s.why] = OUTCOMES[f.status];
      if (/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(String(f.txSignature))) s.tx = f.txSignature;
    },
  };

  function pairNow(p) {
    const { desk, feed, stream } = parts;
    const price = (v) => shiftDecimal(v, p.baseDecimals - p.quoteDecimals);
    const level = (l) => (l ? { price: price(l.price), size: shiftDecimal(l.size, -p.baseDecimals) } : null);
    const out = {
      pair: p.pair, base: p.base, quote: p.quote, sides: p.sides, spreadBps: p.spreadBps,
      live: false, why: null, market: null, buy: null, sell: null,
    };
    if (stopped) return out;
    try {
      const rate = feed.rate(p.pair);
      out.market = rate ? price(rate) : null;
    } catch { /* the desk has met the same error, and says so in its pause */ }

    const paused = desk.pausedFor(p.pair);
    if (paused) return { ...out, why: (PAUSES.find(([re]) => re.test(paused)) || [null, "Quoting is paused. The log says why."])[1] };
    const book = stream.connected() ? desk.bookOf(p.pair) : null;
    if (!book) return out;
    // A refusal that names no pair is about all of them.
    const no = [rejected.get(p.pair), rejected.get(null)].find((r) => r && now() - r.at < REJECTION_MS);
    if (no) return { ...out, why: `Hoyena turned this price down: ${no.why}` };
    return { ...out, live: true, buy: level(book.bids[0]), sell: level(book.asks[0]) };
  }

  function balancesNow() {
    const { balances } = parts;
    if (!balances) return null;
    const seen = new Map();
    for (const p of config.pairs) {
      seen.set(p.baseAccount, [p.base, p.baseDecimals]);
      seen.set(p.quoteAccount, [p.quote, p.quoteDecimals]);
    }
    return {
      ageMs: balances.ageMs(),
      tokens: [...seen].map(([account, [symbol, decimals]]) => {
        const held = balances.of(account);
        return { symbol, amount: held === null ? null : tokens(held, decimals) };
      }),
    };
  }

  function overall(list) {
    if (stopped) return "stopped";
    if (dryRun) return "dry-run";
    if (!parts.stream.connected()) return refusal ? "refused" : "connecting";
    return list.some((p) => p.live) ? "quoting" : "paused";
  }

  return {
    /** Told everything the log is told. Never throws: a page must not be able to stop a trade. */
    note(event, fields = {}) {
      try {
        if (Object.hasOwn(notes, event)) notes[event](fields);
      } catch { /* the log has it */ }
    },
    watch: (running) => { parts = running; },
    read() {
      const list = config.pairs.map(pairNow);
      const state = overall(list);
      return {
        state, refusal: state === "refused" ? refusal : null, dryRun, startedAt, now: now(),
        wallet: dryRun ? null : config.wallet, pairs: list, balances: balancesNow(), swaps,
      };
    },
  };
}

module.exports = { createStatus, KEEP_SWAPS };
