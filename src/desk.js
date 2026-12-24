// A maker desk: quotes from a reference rate, and signs only what it still agrees with.
//
// Deliberately a separate service from the quote API, with its own keys. The quote API arranges
// trades; this takes one side of them. If one process held both the maker's signing key and the
// endpoint that decides which maker wins a route, then "the venue cannot favour its own desk" is
// a promise with nothing behind it. Here it is a different process, holding different keys,
// talking to the venue over the same public socket any other maker uses.
//
// The hard-won rule in this file: NOTHING a counterparty sends is an input to a decision. A sign
// request carries a price, a size and a transaction, and the desk recomputes every consequence
// of them from its own book and its own arithmetic. An earlier version took the counter-amount
// from the request and checked the transaction against THAT -- which the message checker did
// faithfully, confirming the transaction matched a figure the counterparty had chosen. A taker
// could name the desk's own best price, a size inside its own level, and a counter-amount of one
// base unit, and the desk would sign.
//
// Everything slow or external is injected, so the whole desk runs in a test at whatever speed
// the test likes, against the real decision logic.
"use strict";

const { checkFill } = require("./validate");
const { lastLook } = require("./last-look");

// Under the venue's own freshness window (3 seconds), or the desk is
// unquotable for part of every cycle: a book it has not refreshed within that window is not
// offered to anyone, so a slower cadence makes the desk invisible rather than merely stale.
const PUSH_MS = 2000;
const EXPIRY_SEC = 15;
const STALE_FEED_MS = 20000;
const DIVERGENCE_BPS = 100;
const TOLERANCE_BPS = 5;
const SPREAD_BPS = 20;

const SCALE = 10n ** 18n;
const scaled = (v) => {
  const s = String(v).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`not a decimal number: ${JSON.stringify(v)}`);
  const [w, f = ""] = s.split(".");
  if (f.length > 18) throw new Error("more than 18 decimal places");
  return BigInt(w + f.padEnd(18, "0"));
};
const unscaled = (n) => {
  const whole = n / SCALE;
  const frac = (n % SCALE).toString().padStart(18, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
};

/** Reasons the desk refuses before either of the two gates is reached. */
const DESK_DECLINES = {
  UNKNOWN_PAIR: "unknown_pair",
  UNREADABLE_REQUEST: "unreadable_request",
  COUNTER_AMOUNT_WRONG: "counter_amount_does_not_match_price_and_size",
  BOOK_EXPIRED: "book_expired",
  // Named apart from the checker's own stale-blockhash reason: this one is the chain's answer,
  // not a guess from a list, and the two want telling apart when declines are counted.
  STALE_BLOCKHASH: "blockhash_no_longer_valid",
  SIGNING_FAILED: "signing_failed",
  CANNOT_FUND: "balance_too_low",
  WRONG_CHAIN: "wrong_chain",
};

/**
 * What the counter-amount must be, worked out from the price and size rather than accepted.
 *
 * The price convention is the venue's: quote base units per one base base unit. So the quote
 * amount for a trade of `size` base units is `size * price`, which will not usually be a whole
 * number of base units -- and the rounding has to go the maker's way, because a venue that
 * rounds the other way does so on every fill.
 *
 *   asks: the maker sells base and RECEIVES quote, so it must receive at least the exact value.
 *   bids: the maker buys base and PAYS quote, so it must pay at most the exact value.
 *
 * Returned as a bound rather than one number, so the venue is free to round as it likes within
 * the half that cannot cost the maker anything.
 */
function counterAmountFor(side, size, price) {
  const s = BigInt(size);
  if (s <= 0n) throw new Error("size must be positive");
  const p = scaled(price);
  if (p <= 0n) throw new Error("price must be positive");
  const exact = s * p;
  const floor = exact / SCALE;
  const ceil = exact % SCALE === 0n ? floor : floor + 1n;
  return side === "asks"
    ? { atLeast: ceil, atMost: null, exact }
    : { atLeast: null, atMost: floor, exact };
}

function createDesk(opts) {
  const {
    pairs, signingKey, feed, stream, web3,
    second = null, balances = null, lookupTables = null, blockhashes = null, log = () => {},
    now = () => Date.now(),
    setTimer = setTimeout, clearTimer = clearTimeout,
    spreadBps = SPREAD_BPS, toleranceBps = TOLERANCE_BPS,
    pushMs = PUSH_MS, expirySec = EXPIRY_SEC,
    staleFeedMs = STALE_FEED_MS, divergenceBps = DIVERGENCE_BPS,
    // Where sequence numbers start. The venue refuses a book numbered at or below the last one it
    // holds, and after a crash it can still be holding the previous process's. The running desk
    // starts from the clock, so a restart always counts from higher than the run before it.
    firstSeq = 0,
  } = opts;

  if (!Array.isArray(pairs) || !pairs.length) throw new Error("a desk needs at least one pair");
  if (!signingKey || !signingKey.address || typeof signingKey.sign !== "function") {
    throw new Error("a desk needs a signing key that can sign");
  }
  // A zero spread puts the bid and the ask at the same price, which is a crossed book: the venue
  // refuses every one of them (`crossed_book`), so the desk would run, report itself as quoting,
  // and never have a price anywhere. Refused here rather than discovered on the socket.
  if (!(Number(spreadBps) > 0)) {
    throw new Error(`a spread of ${spreadBps} puts the bid at the ask, which is a crossed book`);
  }

  const config = new Map();
  for (const given of pairs) {
    const p = { chain: "solana", ...given };
    // Symbols and mints are both needed and are NOT interchangeable: the venue's book protocol
    // names a pair by symbol, and the message checker compares mint addresses out of the
    // transaction. Conflating them made every fill decline as "wrong mint", because the symbol
    // "IDRX" is not the mint the transfer actually names.
    for (const field of ["pair", "base", "quote", "baseMint", "quoteMint", "baseAccount", "quoteAccount", "size"]) {
      if (!p[field]) throw new Error(`pair ${p.pair || "?"} is missing ${field}`);
    }
    config.set(p.pair, p);
  }

  const books = new Map();
  const paused = new Map();
  // What the venue has been told about each pair on the CURRENT session: "quoting", "paused", or
  // nothing yet. The venue keeps a pause until it is sent `resume` or the session ends, so a desk
  // that pauses and then only sends books again is never quoted: the books are accepted and hidden.
  const told = new Map();
  let seq = firstSeq;
  let timer = null;
  let running = false;
  const counts = { pushed: 0, signed: 0, declined: 0, pauses: 0, outcomes: {} };

  const pauseReasonFor = (pair) => {
    const age = feed.ageMs(pair);
    if (age === null || age === undefined) return "no_feed";
    if (age > staleFeedMs) return `feed_stale_${age}ms`;
    if (feed.jumped && feed.jumped(pair)) return "rate_jumped";
    const mine = feed.rate(pair);
    if (!mine) return "no_rate";
    if (second) {
      const theirs = second.rate(pair);
      // A second feed disagreeing does not tell the desk which one is wrong -- so it stops
      // quoting rather than picking. Quoting the wrong one of two rates that far apart is how a
      // desk gets emptied by somebody who can see both.
      if (!theirs) return "second_feed_silent";
      const a = scaled(mine);
      const b = scaled(theirs);
      const gap = a > b ? a - b : b - a;
      if (gap * 10000n > BigInt(divergenceBps) * b) {
        return `feeds_disagree_by_more_than_${divergenceBps}bps`;
      }
    }
    return null;
  };

  /** The same, for a feed that may throw: it is somebody else's code. Unguarded, one bad read used
   *  to escape `push` before the timer was re-armed, leaving the desk permanently silent while
   *  still reporting itself as running -- and still signing against the last book it ever built. */
  const whyNotQuoting = (pair) => {
    try {
      return pauseReasonFor(pair);
    } catch (e) {
      return `feed_threw_${e.message}`;
    }
  };

  const quoteFor = (pair) => {
    const mid = scaled(feed.rate(pair));
    const half = (mid * BigInt(config.get(pair).spreadBps ?? spreadBps)) / 20000n;
    return { bid: mid - half, ask: mid + half };
  };

  /**
   * One level a side, sized to the lesser of the configured size and what can actually be paid.
   *
   * Which balance bounds a level depends on the side, and the token differs with it. On its asks
   * the desk pays out BASE, so `size` base units need `size` of the base account. On its bids it
   * pays out QUOTE, so `size` base units need `size * price` of the quote account -- a different
   * token, with its own decimals. Checking a base-unit size against a quote-token balance
   * compares two different things and lets the desk quote a bid it cannot fund.
   */
  const levelsFor = (p, price, side) => {
    if (p.sides && p.sides !== "both" && p.sides !== (side === "bids" ? "buy" : "sell")) return [];
    let size = BigInt(p.size);
    if (balances) {
      const account = side === "asks" ? p.baseAccount : p.quoteAccount;
      const held = balances.of(account);
      if (held !== null && held !== undefined) {
        const cap = side === "asks"
          ? BigInt(held)
          // How many base units this much quote token can buy at this price.
          : (BigInt(held) * SCALE) / price;
        if (cap < size) size = cap;
      }
    }
    if (size <= 0n) return [];
    return [{ price: unscaled(price), size: size.toString() }];
  };

  /** Stop showing a pair, and tell the venue so.
   *
   *  An empty book is NOT how this is said: the venue rejects one (`empty_book`), so sending it leaves the last real book standing for the rest of its
   *  expiry while the desk declines every fill against it -- the desk looks like it is reneging.
   *  The venue has a `pause` message for exactly this. */
  function withdraw(pair, why) {
    const had = books.delete(pair);
    // Also said when there was no book here but this session has not been told anything: after a
    // reconnect the venue may still hold the last session's price.
    if (stream.connected() && told.get(pair) !== "paused" && (had || !told.has(pair))) {
      stream.send({ type: "pause", chain: config.get(pair).chain, pairs: [pair] });
      told.set(pair, "paused");
    }
    if (paused.get(pair) !== why) {
      paused.set(pair, why);
      counts.pauses += 1;
      log("maker_desk_paused", { pair, why });
    }
  }

  function push() {
    seq += 1;
    for (const [pair, p] of config) {
      const why = whyNotQuoting(pair);
      if (why) { withdraw(pair, why); continue; }

      let book;
      try {
        const { bid, ask } = quoteFor(pair);
        book = {
          // `base` and `quote` as separate fields, which is what the venue reads. Sending only
          // a combined `pair` got every book rejected as naming no usable pair -- the desk
          // looked like it was quoting and the venue had nothing.
          type: "book", chain: p.chain, pair, base: p.base, quote: p.quote, seq, expiresInSec: expirySec,
          bids: levelsFor(p, bid, "bids"),
          asks: levelsFor(p, ask, "asks"),
        };
      } catch (e) {
        withdraw(pair, `price_threw_${e.message}`);
        continue;
      }

      if (!book.bids.length && !book.asks.length) {
        // Nothing fundable on either side. Withdrawing rather than merely staying silent: a book
        // left in place is a price the desk is still honouring, and it has just established that
        // it cannot pay out on it.
        withdraw(pair, "nothing_to_quote");
        continue;
      }

      if (paused.has(pair)) {
        log("maker_desk_resumed", { pair, after: paused.get(pair) });
        paused.delete(pair);
      }
      // Not connected means nobody can see this price, so it is not one the desk is making.
      if (!stream.connected()) { books.delete(pair); continue; }
      // Stamped, so the signing path can refuse a book the desk has stopped refreshing. Without
      // this the desk advertised a 15-second expiry and would sign against a book of any age.
      books.set(pair, { seq, bids: book.bids, asks: book.asks, at: now() });
      stream.send(book);
      if (told.get(pair) !== "quoting") {
        // After the book, not before it: resuming first would briefly re-offer whatever older
        // price the venue still holds for this pair.
        stream.send({ type: "resume", chain: p.chain, pairs: [pair] });
        told.set(pair, "quoting");
      }
      counts.pushed += 1;
    }
  }

  /** What the timer calls: push, then re-arm no matter what push did.
   *
   *  The re-arm is in a `finally` because the alternative has been tested and is bad: a throw on
   *  the way through `push` left no timer armed and `running` still true, so the desk went quiet
   *  for good without ever saying so. */
  function tick() {
    if (!running) return;
    try {
      push();
    } catch (e) {
      log("maker_desk_push_threw", { err: e.message });
    } finally {
      if (running) timer = setTimer(tick, pushMs);
    }
  }

  /**
   * A sign request arrived. Three gates, in this order, and all must pass:
   *
   *   1. the request's own numbers are consistent   (here -- price x size, recomputed)
   *   2. the message does what was agreed           (validate.js -- about bytes)
   *   3. the desk still wants the trade             (last-look.js -- about its own book)
   *
   * Order matters. The amounts have to be established before the message is checked against
   * them, or the check confirms the message against figures the counterparty chose. And the
   * bytes are checked before the price, so a message that does not describe the agreed trade is
   * refused before its price is ever considered.
   */
  async function onSignRequest(msg) {
    if (!msg || typeof msg !== "object") return decline(msg, DESK_DECLINES.UNREADABLE_REQUEST);
    const p = config.get(msg.pair);
    if (!p) return decline(msg, DESK_DECLINES.UNKNOWN_PAIR);
    if (msg.chain !== undefined && msg.chain !== p.chain) {
      return decline(msg, DESK_DECLINES.WRONG_CHAIN, String(msg.chain));
    }
    const side = msg.side === "asks" || msg.side === "bids" ? msg.side : null;
    if (!side) return decline(msg, DESK_DECLINES.UNREADABLE_REQUEST, `side ${msg.side}`);

    // GATE 1. Everything below is derived, never accepted. A counter-amount in the request is
    // checked against this, not used in place of it.
    let bound;
    try {
      bound = counterAmountFor(side, msg.size, msg.price);
    } catch (e) {
      // Malformed numbers from a counterparty are a decline, not a throw. Thrown, the exception
      // escaped and no answer was ever sent, leaving the venue waiting out the deadline.
      return decline(msg, DESK_DECLINES.UNREADABLE_REQUEST, e.message);
    }
    let counter;
    try {
      counter = BigInt(msg.counterAmount);
    } catch {
      return decline(msg, DESK_DECLINES.UNREADABLE_REQUEST, "counterAmount is not a whole number");
    }
    if (bound.atLeast !== null && counter < bound.atLeast) {
      return decline(msg, DESK_DECLINES.COUNTER_AMOUNT_WRONG,
        `${counter} is less than the ${bound.atLeast} that ${msg.size} at ${msg.price} is worth`);
    }
    if (bound.atMost !== null && counter > bound.atMost) {
      return decline(msg, DESK_DECLINES.COUNTER_AMOUNT_WRONG,
        `${counter} is more than the ${bound.atMost} that ${msg.size} at ${msg.price} is worth`);
    }

    const size = BigInt(msg.size).toString();
    const payOut = side === "asks"
      ? { mint: p.baseMint, amount: size, destination: msg.takerBaseAccount, source: p.baseAccount }
      : { mint: p.quoteMint, amount: counter.toString(), destination: msg.takerQuoteAccount, source: p.quoteAccount };
    const receive = side === "asks"
      ? { mint: p.quoteMint, amount: counter.toString() }
      : { mint: p.baseMint, amount: size };

    // GATE 2. The tables are read by the desk or not read at all. Taking them from the request
    // let the counterparty tell the checker what its own lookup tables contain, which voids
    // every account check for any route that uses one: a payout whose destination resolves
    // on-chain to the sender's account, declared as the taker's, passed.
    let tables = null;
    if (lookupTables) {
      try {
        tables = await lookupTables.read(msg.transaction);
      } catch (e) {
        log("maker_desk_table_read_failed", { fillId: msg.fillId, err: e.message });
        tables = null;
      }
    }
    // `recentBlockhashes` is left null on purpose. The checker can compare a blockhash against a
    // list, but a list is the wrong instrument: whether the chain will still take this message is
    // a question only the chain can answer, and it is asked below, once the cheaper checks on the
    // bytes have passed. The durable-nonce check inside the checker does not depend on it.
    const checked = checkFill(msg.transaction, {
      makerKey: signingKey.address,
      makerAccounts: [p.baseAccount, p.quoteAccount],
      payOut, receive,
    }, { web3, lookupTables: tables, recentBlockhashes: null });
    if (!checked.ok) return decline(msg, checked.reason, checked.detail);

    // Asked AFTER the byte checks, so a fill that was never signable does not spend an RPC call,
    // and asked of the chain rather than of a list this desk keeps. Unreadable bytes here are not
    // a decline: `checkFill` has already read this message, so anything thrown is the desk's own
    // problem, and the fill is judged on the checks that did run.
    if (blockhashes) {
      let stillGood = true;
      let bh = null;
      try {
        // Either form, as `checkFill` takes it: base64, or the transaction itself.
        const parsed = typeof msg.transaction === "string"
          ? web3.VersionedTransaction.deserialize(Buffer.from(msg.transaction, "base64"))
          : msg.transaction;
        bh = parsed.message.recentBlockhash;
        stillGood = await blockhashes.valid(bh);
      } catch (e) {
        // Fails open; see `createBlockhashes`. Signing something already dead cannot cost
        // anything, and refusing a live fill costs a trade.
        log("maker_desk_blockhash_check_failed", { fillId: msg.fillId, err: e.message });
        stillGood = true;
      }
      if (!stillGood) return decline(msg, DESK_DECLINES.STALE_BLOCKHASH, bh);
    }

    // GATE 3. Against the book the desk is showing now, and only while that book is still one
    // it would publish. A book it has stopped refreshing is not a price it is still making.
    const held = books.get(msg.pair);
    if (held && now() - held.at > expirySec * 1000) {
      return decline(msg, DESK_DECLINES.BOOK_EXPIRED, `${now() - held.at}ms old`);
    }
    let look;
    try {
      look = lastLook(
        { pair: msg.pair, side, price: msg.price, size: msg.size, seq: msg.seq },
        // Asked of the feed again, not only of the last push: a rate that jumped since then has
        // not withdrawn the book yet, and that gap is when somebody would want the old price.
        held ? { ...held, paused: paused.has(msg.pair) || !!whyNotQuoting(msg.pair) } : null,
        { toleranceBps },
      );
    } catch (e) {
      return decline(msg, DESK_DECLINES.UNREADABLE_REQUEST, e.message);
    }
    if (!look.ok) return decline(msg, look.reason, look.detail);

    // The book was sized to the balance when it was published. Another fill may have been signed
    // since, and its transfer is not on chain yet, so the balance is checked again here and then
    // held until the venue says what became of the fill.
    if (balances) {
      const held = balances.of(payOut.source);
      if (held !== null && held !== undefined && BigInt(held) < BigInt(payOut.amount)) {
        return decline(msg, DESK_DECLINES.CANNOT_FUND, `${held} left, ${payOut.amount} asked for`);
      }
      if (balances.hold) balances.hold(msg.fillId, payOut.source, payOut.amount);
    }

    let signature;
    try {
      signature = await signingKey.sign(msg.transaction);
    } catch (e) {
      // A signing failure is the desk's own problem and must not look like a refusal to trade:
      // the venue needs to know this fill is dead and the operator needs to know why.
      if (balances && balances.release) balances.release(msg.fillId);
      log("maker_desk_sign_failed", { pair: msg.pair, fillId: msg.fillId, err: e.message });
      return decline(msg, DESK_DECLINES.SIGNING_FAILED);
    }
    counts.signed += 1;
    log("maker_desk_signed", {
      pair: msg.pair, fillId: msg.fillId, side, size, counterAmount: counter.toString(), seq: msg.seq, bookSeq: look.detail.bookSeq,
    });
    stream.send({ type: "signature", fillId: msg.fillId, signature });
    return { ok: true, fillId: msg.fillId };
  }

  /** What became of a fill. Only worth acting on for the money it was holding. */
  function onOutcome(msg) {
    counts.outcomes[msg.status] = (counts.outcomes[msg.status] || 0) + 1;
    log("maker_desk_outcome", { fillId: msg.fillId, status: msg.status, txSignature: msg.txSignature });
    if (balances && balances.settle) balances.settle(msg.fillId, msg.status);
  }

  function decline(msg, reason, detail = null) {
    counts.declined += 1;
    const fillId = msg && msg.fillId;
    const { pair, side, size, counterAmount } = msg || {};
    log("maker_desk_declined", { pair, fillId, side, size, counterAmount, reason, detail });
    stream.send({ type: "decline", fillId, reason });
    return { ok: false, reason, detail };
  }

  return {
    start() {
      if (running) return;
      running = true;
      stream.onMessage((msg) => {
        if (msg && msg.type === "signRequest") {
          // Never awaited by the caller: one slow fill must not hold up the next message.
          Promise.resolve(onSignRequest(msg)).catch((e) => log("maker_desk_fill_threw", { err: e.message }));
        } else if (msg && msg.type === "outcome") {
          onOutcome(msg);
        }
      });
      // A new session has been told nothing, whatever the last one was told.
      if (stream.onSession) stream.onSession(() => { told.clear(); if (running) push(); });
      tick();
    },
    stop() {
      running = false;
      if (timer) clearTimer(timer);
      timer = null;
      // Forgotten, not kept. A stopped desk that still holds its books went on signing against
      // them, which is the one thing stopping was supposed to prevent.
      books.clear();
      told.clear();
    },
    push,
    onSignRequest,
    bookOf: (pair) => books.get(pair) || null,
    pausedFor: (pair) => paused.get(pair) || null,
    status: () => ({
      ...counts, outcomes: { ...counts.outcomes },
      running, seq,
      pairs: [...config.keys()],
      showing: [...books.keys()],
      // After the counts, not before: spread last, `paused` was overwritten by the pause counter
      // and the per-pair reasons were never visible here at all.
      paused: Object.fromEntries(paused),
    }),
  };
}

module.exports = {
  createDesk, counterAmountFor, DESK_DECLINES,
  PUSH_MS, EXPIRY_SEC, STALE_FEED_MS, DIVERGENCE_BPS, TOLERANCE_BPS, SPREAD_BPS, scaled, unscaled,
};
