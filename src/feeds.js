// Where the desk's prices come from.
//
// Every feed answers the same three things: `refresh()` reads it, `rate(pair)` is the last rate as
// a person writes it (18414.34 IDRX per USDC), and `ageMs(pair)` is how old that rate is. A rate
// older than the feed's own limit is reported as missing, which makes the desk stop quoting.
//
// All of these are rates between CURRENCIES. None of them notices a token that has lost its peg.
"use strict";

const PYTH_USD_PER = {
  SGD: "396a969a9c1480fa15ed50bc59149e2c0075a72fe8f458ed941ddec48bdb4918",
  IDR: "6693afcd49878bbd622e46bd805e7177932cf6ab0b1c91b135d71151b9207433",
  MYR: "6049eac22964b1ac2119e54c98f3caa165817d84273a121ee122fafb664a8094",
};

// How far a rate may move before the desk stops, and for how long it then has to stay put.
const MAX_JUMP_BPS = 50;
const JUMP_WINDOW_MS = 5 * 60000;

/** A rate as a plain decimal string. Never exponent form, and never more places than a price holds. */
function decimalString(x) {
  if (!Number.isFinite(x) || x <= 0) throw new Error(`not a usable rate: ${x}`);
  const places = Math.min(12, Math.max(0, 11 - Math.floor(Math.log10(x))));
  const text = x.toFixed(places);
  if (Number(text) === 0) throw new Error(`rate too small to write down: ${x}`);
  return text;
}

async function getJson(url, { headers = {}, fetchFn = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const res = await fetchFn(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * The part every feed shares: remember what was read and when it was true, and survive a failure.
 *
 * `read` returns `{ pair: { rate, at } }`. A failed read is logged and otherwise ignored, because
 * the rate already held growing old is what stops the desk, and it says more than dropping it would.
 */
function remember({ name, read, maxAgeMs = Infinity, log = () => {}, now = Date.now }) {
  const seen = new Map();
  let reading = null;
  const ageMs = (pair) => (seen.has(pair) ? now() - seen.get(pair).at : null);
  return {
    name,
    ageMs,
    rate: (pair) => (seen.has(pair) && ageMs(pair) <= maxAgeMs ? seen.get(pair).rate : null),
    // One read at a time: a slow source must not be asked again on top of itself, nor be able to
    // write an older answer over a newer one.
    refresh: () => {
      if (!reading) {
        reading = (async () => {
          try {
            for (const [pair, v] of Object.entries(await read())) seen.set(pair, v);
          } catch (e) {
            // Node reports every network failure as "fetch failed" and keeps the reason in `cause`.
            log("feed_refresh_failed", { feed: name, err: (e.cause && e.cause.message) || e.message });
          }
        })().finally(() => { reading = null; });
      }
      return reading;
    },
  };
}

/** Rates for the pairs, from "how many of each currency one dollar buys". */
function crossRates(pairs, perUsd) {
  const out = {};
  for (const p of pairs) {
    const base = perUsd(p.baseCurrency);
    const quote = perUsd(p.quoteCurrency);
    if (!base || !quote) continue;
    out[p.pair] = { rate: decimalString(quote.value / base.value), at: Math.min(base.at, quote.at) };
  }
  return out;
}

/** What sits at "data.rates.SGD" in an answer. */
const valueAt = (body, dotted) => dotted.split(".").reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), body);

const fill = (text, values) => text.replace(/\{([A-Z]+)\}/g, (whole, name) => (Object.hasOwn(values, name) ? values[name] : whole));

/** A moment in milliseconds, from the ways sources write one: seconds, milliseconds, or a date. */
function moment(value) {
  const n = typeof value === "string" && !/^\d+(\.\d+)?$/.test(value) ? Date.parse(value) : Number(value);
  if (!(n > 0)) throw new Error(`the time it gives is not one this bot can read: ${JSON.stringify(value)}`);
  return n < 1e11 ? n * 1000 : n;
}

/**
 * Any source that answers with JSON over HTTP.
 *
 * With no `path` it must answer in the form this bot defines, `{ rates: { "USDC/IDRX": "18414.34" } }`,
 * where `timestamp` and `degraded` are optional. With a `path` it can be somebody else's API, and the
 * url and path say what to put where:
 *
 *   {CURRENCY}         the source gives each currency per dollar. Read once for each currency.
 *   {BASE}, {QUOTE}    the source gives a rate for two currencies. Read once for each pair.
 *   {KEY}              the operator's own API key, so that it is not written in the settings file.
 */
function httpFeed({ url, path, timePath, headers = {}, key, pairs = [], log, now = Date.now, fetchFn, maxAgeMs }) {
  const withKey = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, fill(v, { KEY: key })]));
  const perDollar = `${url} ${path}`.includes("{CURRENCY}");

  const own = async () => {
    const body = await getJson(fill(url, { KEY: encodeURIComponent(key) }), { headers: withKey, fetchFn });
    if (body.degraded) throw new Error("the feed says it is degraded");
    const when = body.timestamp === undefined ? now() : moment(body.timestamp);
    return Object.fromEntries(Object.entries(body.rates || {})
      .map(([pair, rate]) => [pair, { rate: String(rate), at: Math.min(when, now()) }]));
  };

  const theirs = async () => {
    // One request however many rates come out of it: many sources answer with all of them at once.
    const asked = new Map();
    const read = async (values) => {
      const full = fill(url, { ...values, KEY: encodeURIComponent(key) });
      if (!asked.has(full)) asked.set(full, getJson(full, { headers: withKey, fetchFn }));
      const body = await asked.get(full);
      const where = fill(path, values);
      const value = Number(valueAt(body, where));
      if (!(value > 0)) throw new Error(`no rate at "${where}" in its answer`);
      const when = timePath ? moment(valueAt(body, fill(timePath, values))) : now();
      return { value, at: Math.min(when, now()) };
    };
    if (perDollar) {
      const currencies = [...new Set(pairs.flatMap((p) => [p.baseCurrency, p.quoteCurrency]))].filter((c) => c !== "USD");
      const got = new Map([["USD", { value: 1, at: now() }]]);
      await Promise.all(currencies.map(async (c) => got.set(c, await read({ CURRENCY: c }))));
      return crossRates(pairs, (c) => got.get(c));
    }
    return Object.fromEntries(await Promise.all(pairs.map(async (p) => {
      if (p.baseCurrency === p.quoteCurrency) return [p.pair, { rate: "1", at: now() }];
      const got = await read({ BASE: p.baseCurrency, QUOTE: p.quoteCurrency });
      return [p.pair, { rate: decimalString(got.value), at: got.at }];
    })));
  };

  return remember({ name: url, log, now, maxAgeMs, read: path ? theirs : own });
}

const FEEDS = {
  http: (o) => {
    if (!o.url) throw new Error('a feed of type "http" needs a url');
    return httpFeed(o);
  },

  // No key needed. It sends no timestamp, so its age is only how long ago it last answered.
  coinbase: ({ pairs, log, now = Date.now, fetchFn, maxAgeMs }) => remember({
    name: "coinbase", log, now, maxAgeMs,
    read: async () => {
      const body = await getJson("https://api.coinbase.com/v2/exchange-rates?currency=USD", { fetchFn });
      const rates = (body.data && body.data.rates) || {};
      const at = now();
      return crossRates(pairs, (c) => {
        const value = c === "USD" ? 1 : Number(rates[c]);
        return value > 0 ? { value, at } : null;
      });
    },
  }),

  // Live and timestamped, so it goes stale when the FX market shuts for the weekend and the desk
  // stops with it. Pyth has required a key since August 2026.
  pyth: ({ pairs, apiKey, log, now = Date.now, fetchFn, maxAgeMs = 60000 }) => {
    if (!apiKey) throw new Error("the pyth feed needs PYTH_API_KEY; get one at https://app.pyth.com");
    const currencies = [...new Set(pairs.flatMap((p) => [p.baseCurrency, p.quoteCurrency]))];
    const wanted = currencies.filter((c) => c !== "USD");
    for (const c of wanted) if (!PYTH_USD_PER[c]) throw new Error(`no Pyth feed is set up here for ${c}`);
    if (!wanted.length) throw new Error("the pyth feed has nothing to read for dollar-only pairs");
    const url = "https://hermes.pyth.network/v2/updates/price/latest?parsed=true&"
      + wanted.map((c) => `ids[]=${PYTH_USD_PER[c]}`).join("&");
    return remember({
      name: "pyth", log, now, maxAgeMs,
      read: async () => {
        const body = await getJson(url, { fetchFn, headers: { authorization: `Bearer ${apiKey}` } });
        const byId = new Map((body.parsed || []).map((p) => [String(p.id).replace(/^0x/, ""), p.price]));
        return crossRates(pairs, (c) => {
          if (c === "USD") return { value: 1, at: now() };
          const p = byId.get(PYTH_USD_PER[c]);
          const value = p ? Number(p.price) * 10 ** Number(p.expo) : 0;
          return value > 0 ? { value, at: Number(p.publish_time) * 1000 } : null;
        });
      },
    });
  },
};

/**
 * A feed that also notices a rate moving too far, too fast.
 *
 * Each reading is compared with every one from the last few minutes, so a slide made of small steps
 * counts as well as a single leap, and with the one just before it however old, so a move that
 * happened while the feed was down does not go unseen. A jump starts the comparison again from the
 * new rate: `jumped(pair)` then stays true until the rate has held there for the whole window.
 *
 * It resumes by itself, so it does not catch a source that goes wrong and stays wrong.
 */
function watchJumps(feed, pairs, { maxJumpBps = MAX_JUMP_BPS, windowMs = JUMP_WINDOW_MS, now = Date.now } = {}) {
  const recent = new Map(pairs.map((p) => [p.pair, []]));
  const jumpedAt = new Map();
  function note(pair) {
    const rate = Number(feed.rate(pair));
    if (!(rate > 0)) return;
    const at = now();
    const held = recent.get(pair);
    const before = held.filter((r, i) => i === held.length - 1 || at - r.at <= windowMs);
    const far = before.some((r) => Math.abs(rate / r.rate - 1) * 10000 > maxJumpBps);
    if (far) jumpedAt.set(pair, at);
    recent.set(pair, far ? [{ rate, at }] : [...before, { rate, at }]);
  }
  return {
    ...feed,
    refresh: async () => {
      await feed.refresh();
      for (const p of pairs) note(p.pair);
    },
    jumped: (pair) => jumpedAt.has(pair) && now() - jumpedAt.get(pair) < windowMs,
  };
}

function createFeed(options) {
  const make = Object.hasOwn(FEEDS, options.type) ? FEEDS[options.type] : null;
  if (!make) throw new Error(`unknown feed type "${options.type}"; use one of ${Object.keys(FEEDS).join(", ")}`);
  return make(options);
}

module.exports = {
  createFeed, watchJumps, decimalString, MAX_JUMP_BPS, JUMP_WINDOW_MS, FEED_TYPES: Object.keys(FEEDS),
};
