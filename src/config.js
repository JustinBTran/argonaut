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

const FIELDS = ["venueUrl", "rpcUrl", "keyFile", "feed", "secondFeed", "maxFeedGapBps", "maxJumpBps", "pairs"];
const SIDES = ["both", "buy", "sell"];
const PAIR_FIELDS = ["chain", "pair", "sides", "spreadBps", "baseAccount", "quoteAccount", "size"];
const FEED_FIELDS = ["type", "url"];

function onlyKnown(object, known, where) {
  if (!object || typeof object !== "object" || Array.isArray(object)) throw new Error(`${where} must be an object`);
  for (const k of Object.keys(object)) {
    if (!known.includes(k)) throw new Error(`${where} has an unknown setting "${k}"; it takes ${known.join(", ")}`);
  }
}

/** One pair as the operator writes it, filled in with what the desk needs to know about its tokens. */
function expandPair(p, where, accountsRequired) {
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
  for (const field of ["baseAccount", "quoteAccount"]) {
    if (accountsRequired && !ADDRESS.test(String(p[field] || ""))) throw new Error(`${where}.${field} is not a Solana address`);
  }
  if (accountsRequired && p.baseAccount === p.quoteAccount) throw new Error(`${where} names one account for both tokens`);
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
    baseAccount: p.baseAccount, quoteAccount: p.quoteAccount,
  };
}

function bps(value, fallback, where) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0 || value >= 10000) throw new Error(`${where} must be a whole number between 1 and 9999`);
  return value;
}

function readFeed(feed, where) {
  onlyKnown(feed, FEED_FIELDS, where);
  if (!FEED_TYPES.includes(feed.type)) throw new Error(`${where}.type must be one of ${FEED_TYPES.join(", ")}`);
  if (feed.type === "http" && !feed.url) throw new Error(`${where} is of type "http" and needs a url`);
  return { ...feed };
}

/** `accountsRequired` is off for a dry run, so somebody can see prices before opening accounts. */
function loadConfig(file, { env = process.env, accountsRequired = true } = {}) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  onlyKnown(raw, FIELDS, file);
  if (!Array.isArray(raw.pairs) || !raw.pairs.length) throw new Error(`${file} needs at least one pair`);
  const pairs = raw.pairs.map((p, i) => expandPair(p, `pairs[${i}]`, accountsRequired));
  const names = pairs.map((p) => p.pair);
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) throw new Error(`${file} lists ${twice} twice`);

  const feed = readFeed(raw.feed || { type: "coinbase" }, "feed");
  const secondFeed = raw.secondFeed ? readFeed(raw.secondFeed, "secondFeed") : null;
  if (secondFeed && secondFeed.type === feed.type && secondFeed.url === feed.url) {
    throw new Error("feed and secondFeed are the same source, so comparing them checks nothing");
  }
  const maxJumpBps = bps(raw.maxJumpBps, MAX_JUMP_BPS, "maxJumpBps");
  // Can be tightened, not loosened: this is what stands between a bad rate and the operator's money.
  if (maxJumpBps > MAX_JUMP_BPS) throw new Error(`maxJumpBps can be at most ${MAX_JUMP_BPS}`);
  return {
    venueUrl: raw.venueUrl || DEFAULT_VENUE,
    // An RPC address often has a key in it, so the environment may supply it instead of the file.
    rpcUrl: env.SOLANA_RPC_URL || raw.rpcUrl || DEFAULT_RPC,
    apiKey: env.HOYENA_MAKER_API_KEY || null,
    pythApiKey: env.PYTH_API_KEY || null,
    keyFile: path.resolve(path.dirname(file), raw.keyFile || "argonaut-key.json"),
    feed, secondFeed, pairs, maxJumpBps,
    maxFeedGapBps: bps(raw.maxFeedGapBps, DIVERGENCE_BPS, "maxFeedGapBps"),
  };
}

module.exports = { loadConfig, DEFAULT_VENUE };
