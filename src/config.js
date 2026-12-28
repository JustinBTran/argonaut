// The desk's settings, read once at startup and refused if anything in them is wrong.
//
// Strict on purpose. A misspelled "spreadBps" that was quietly ignored would have the desk quoting
// the default spread while its operator believes otherwise.
"use strict";

const fs = require("fs");
const path = require("path");
const { TOKENS } = require("./tokens");
const { shiftDecimal } = require("./prices");
const { FEED_TYPES, MAX_JUMP_BPS } = require("./feeds");
const { SPREAD_BPS, DIVERGENCE_BPS } = require("./desk");

const DEFAULT_VENUE = "wss://hoyena-quote-api.onrender.com/v1/maker/stream";
const DEFAULT_RPC = "https://api.mainnet-beta.solana.com";
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const FIELDS = ["venueUrl", "rpcUrl", "keyFile", "wallet", "feed", "secondFeed", "maxFeedGapBps", "maxJumpBps", "pairs"];
const SIDES = ["both", "buy", "sell"];
const PAIR_FIELDS = ["chain", "pair", "sides", "spreadBps", "size"];
const HTTP_FIELDS = ["url", "path", "timePath", "headers"];
const FEED_FIELDS = ["type", ...HTTP_FIELDS, "everySec", "maxAgeSec"];

function onlyKnown(object, known, where) {
  if (!object || typeof object !== "object" || Array.isArray(object)) throw new Error(`${where} must be an object`);
  for (const k of Object.keys(object)) {
    if (!known.includes(k)) throw new Error(`${where} has an unknown setting "${k}"; it takes ${known.join(", ")}`);
  }
}

/** One pair as the operator writes it, filled in with what the desk needs to know about its tokens. */
function expandPair(p, where) {
  onlyKnown(p, PAIR_FIELDS, where);
  if (!Object.hasOwn(TOKENS, String(p.chain))) {
    throw new Error(`${where}.chain should be one of ${Object.keys(TOKENS).join(", ")}, the only chains this bot can trade on`);
  }
  const tokens = TOKENS[p.chain];
  const sides = p.sides === undefined ? "both" : p.sides;
  if (!SIDES.includes(sides)) throw new Error(`${where}.sides must be one of ${SIDES.join(", ")}`);
  const [base, quote, extra] = String(p.pair || "").split("/");
  if (!base || !quote || extra !== undefined || base === quote) throw new Error(`${where}.pair should look like "USDC/IDRX"`);
  for (const symbol of [base, quote]) {
    if (!Object.hasOwn(tokens, symbol)) {
      throw new Error(`${where}: ${symbol} is not a token this bot knows; on ${p.chain} it knows ${Object.keys(tokens).join(", ")}`);
    }
  }
  if (typeof p.size !== "string" || !/^\d+(\.\d+)?$/.test(p.size)) {
    throw new Error(`${where}.size should be an amount of ${base} in quotes, like "250"`);
  }
  const b = tokens[base];
  const q = tokens[quote];
  const size = shiftDecimal(p.size, b.decimals);
  if (!/^[1-9]\d*$/.test(size)) throw new Error(`${where}.size: ${p.size} is not an amount ${base} can hold (${b.decimals} decimals)`);
  return {
    chain: p.chain, pair: p.pair, base, quote, size, sides,
    spreadBps: bps(p.spreadBps, SPREAD_BPS, `${where}.spreadBps`),
    baseMint: b.mint, quoteMint: q.mint,
    baseDecimals: b.decimals, quoteDecimals: q.decimals,
    baseCurrency: b.currency, quoteCurrency: q.currency,
  };
}

function bps(value, fallback, where) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0 || value >= 10000) throw new Error(`${where} must be a whole number between 1 and 9999`);
  return value;
}

function seconds(value, fallback, { min, max }, where) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${where} must be a whole number between ${min} and ${max}`);
  return value;
}

/** Where a rate comes from, with how often to ask and how old an answer may get. */
function readFeed(feed, where, env) {
  onlyKnown(feed, FEED_FIELDS, where);
  if (!FEED_TYPES.includes(feed.type)) throw new Error(`${where}.type must be one of ${FEED_TYPES.join(", ")}`);
  const http = feed.type === "http";
  for (const field of HTTP_FIELDS) {
    if (!http && feed[field] !== undefined) throw new Error(`${where}.${field} is only for a source of type "http"`);
  }
  if (http) {
    if (!/^https?:\/\//.test(String(feed.url))) throw new Error(`${where}.url should be the web address your rate comes from`);
    const headers = feed.headers === undefined ? {} : feed.headers;
    if (!headers || typeof headers !== "object" || Object.values(headers).some((v) => typeof v !== "string")) {
      throw new Error(`${where}.headers must be an object of text values`);
    }
    for (const field of ["path", "timePath"]) {
      if (feed[field] !== undefined && (typeof feed[field] !== "string" || !feed[field])) throw new Error(`${where}.${field} should look like "data.rate"`);
    }
    const asks = `${feed.url} ${feed.path || ""}`;
    if (!feed.path && (feed.timePath || /\{(BASE|QUOTE|CURRENCY)\}/.test(asks))) {
      throw new Error(`${where} needs a path, which says where the rate is in the answer`);
    }
    // Without one of these, every pair would be given the same number.
    if (feed.path && !/\{CURRENCY\}/.test(asks) && !(/\{BASE\}/.test(asks) && /\{QUOTE\}/.test(asks))) {
      throw new Error(`${where} must use {CURRENCY}, or both {BASE} and {QUOTE}, in its url or path`);
    }
    if (`${asks} ${Object.values(headers).join(" ")}`.includes("{KEY}") && !env.RATE_API_KEY) {
      throw new Error(`${where} uses {KEY}, so set RATE_API_KEY`);
    }
  }
  const everySec = seconds(feed.everySec, http ? 10 : 3, { min: 1, max: 900 }, `${where}.everySec`);
  const maxAgeSec = seconds(feed.maxAgeSec, Math.max(20, everySec * 3), { min: 2, max: 3600 }, `${where}.maxAgeSec`);
  if (maxAgeSec <= everySec) throw new Error(`${where}.maxAgeSec must be more than everySec, or the rate is too old before it is read again`);
  return { ...feed, everySec, maxAgeSec };
}

/** Settings already parsed, checked as strictly as a file's would be.
 *
 *  Split out from `loadConfig` so the setup page can check what an operator is about to save
 *  before it is written: the page and the bot must agree on what is valid, and the only way to be
 *  sure of that is for both to run this. `file` is still taken, because a message that names the
 *  setting without naming the file it is in is half an answer, and `keyFile` is resolved against
 *  the folder that file sits in. */
function readConfig(raw, { file = "argonaut.json", env = process.env } = {}) {
  onlyKnown(raw, FIELDS, file);
  if (!Array.isArray(raw.pairs) || !raw.pairs.length) throw new Error(`${file} needs at least one pair`);
  const pairs = raw.pairs.map((p, i) => expandPair(p, `pairs[${i}]`));
  const names = pairs.map((p) => p.pair);
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) throw new Error(`${file} lists ${twice} twice`);

  if (!raw.feed) throw new Error(`${file} needs a feed: where your rate comes from. See "Choose your rate" in the README`);
  const feed = readFeed(raw.feed, "feed", env);
  const secondFeed = raw.secondFeed ? readFeed(raw.secondFeed, "secondFeed", env) : null;
  if (secondFeed && secondFeed.type === feed.type && secondFeed.url === feed.url && secondFeed.path === feed.path) {
    throw new Error("feed and secondFeed are the same source, so comparing them checks nothing");
  }
  if (raw.wallet !== undefined && !ADDRESS.test(String(raw.wallet))) throw new Error("wallet should be the address of the wallet that holds your tokens");
  const maxJumpBps = bps(raw.maxJumpBps, MAX_JUMP_BPS, "maxJumpBps");
  // Can be tightened, not loosened: this is what stands between a bad rate and the operator's money.
  if (maxJumpBps > MAX_JUMP_BPS) throw new Error(`maxJumpBps can be at most ${MAX_JUMP_BPS}`);
  return {
    venueUrl: raw.venueUrl || DEFAULT_VENUE,
    // An RPC address often has a key in it, so the environment may supply it instead of the file.
    rpcUrl: env.SOLANA_RPC_URL || raw.rpcUrl || DEFAULT_RPC,
    apiKey: env.HOYENA_MAKER_API_KEY || null,
    pythApiKey: env.PYTH_API_KEY || null,
    rateApiKey: env.RATE_API_KEY || "",
    keyFile: path.resolve(path.dirname(file), raw.keyFile || "argonaut-key.txt"),
    // Only set when the key is an approved one, and the tokens are in a different wallet.
    wallet: raw.wallet || null,
    feed, secondFeed, pairs, maxJumpBps,
    maxFeedGapBps: bps(raw.maxFeedGapBps, DIVERGENCE_BPS, "maxFeedGapBps"),
  };
}

function loadConfig(file, { env = process.env } = {}) {
  return readConfig(JSON.parse(fs.readFileSync(file, "utf8")), { file, env });
}

module.exports = { loadConfig, readConfig, DEFAULT_VENUE, FIELDS, PAIR_FIELDS, SIDES };
