// The desk, wired to the real world and running.
"use strict";

const w3 = require("@solana/web3.js");
const { createDesk } = require("./desk");
const { createFeed, watchJumps } = require("./feeds");
const { venuePrices, shiftDecimal } = require("./prices");
const { createConnection } = require("./connection");
const { createStatus } = require("./status");
const { createTableReader, createBlockhashes, createBalances } = require("./chain");

const BALANCE_MS = 5000;

const jsonLog = (event, fields = {}) => {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`);
};

function feedsFor(config, log) {
  const make = (feed, options) => venuePrices(
    createFeed({
      ...feed, pairs: config.pairs, apiKey: config.pythApiKey, key: config.rateApiKey, maxAgeMs: feed.maxAgeSec * 1000, log,
    }), config.pairs, options,
  );
  const feed = watchJumps(make(config.feed, { log }), config.pairs, { maxJumpBps: config.maxJumpBps });
  return { feed, second: config.secondFeed ? make(config.secondFeed) : null };
}

/** A venue that is not there: says what would have been quoted, in the prices a person reads. */
function dryStream(pairs, log) {
  const byName = new Map(pairs.map((p) => [p.pair, p]));
  return {
    connected: () => true,
    onMessage: () => {},
    send: (msg) => {
      if (msg.type !== "book") return;
      const p = byName.get(msg.pair);
      const level = (l) => (l
        ? { price: shiftDecimal(l.price, p.baseDecimals - p.quoteDecimals), size: shiftDecimal(l.size, -p.baseDecimals) }
        : null);
      log("would_quote", { chain: msg.chain, pair: msg.pair, buy: level(msg.bids[0]), sell: level(msg.asks[0]) });
    },
  };
}

// A dry run is never asked to sign, and could not if it were.
const NO_KEY = { address: "dry-run", sign: async () => { throw new Error("a dry run signs nothing"); } };

/** Start the desk. Resolves, once its first readings are in, to `{ desk, status, halt, stop }`. */
async function run(config, { signingKey, dryRun = false, log: write = jsonLog } = {}) {
  if (!dryRun && !config.apiKey) throw new Error("HOYENA_MAKER_API_KEY is required; Hoyena issues it when you are signed up");
  const status = createStatus({ config, dryRun });
  const log = (event, fields) => { write(event, fields); status.note(event, fields); };
  const { feed, second } = feedsFor(config, log);
  const stream = dryRun
    ? dryStream(config.pairs, log)
    : createConnection({ url: config.venueUrl, apiKey: config.apiKey, signingKey, log });
  // A dry run is for looking at prices, so it does not need funded accounts and shows full sizes.
  const balances = dryRun ? null : createBalances({
    rpc: config.rpcUrl, signer: signingKey.address, log,
    accounts: config.pairs.flatMap((p) => [p.baseAccount, p.quoteAccount]),
  });

  const readFeeds = () => Promise.all([feed.refresh(), second && second.refresh()]);
  // Before the first quote, so the desk does not open by announcing a pause it does not mean, nor
  // by offering a size it has not checked it can pay.
  await Promise.all([readFeeds(), balances && balances.refresh()]);

  // Nor does it have a wallet to have worked out token accounts from.
  const pairs = dryRun ? config.pairs.map((p) => ({ ...p, baseAccount: "none", quoteAccount: "none" })) : config.pairs;
  const desk = createDesk({
    pairs, signingKey: dryRun ? NO_KEY : signingKey, feed, second, stream, web3: w3, log, balances,
    staleFeedMs: config.feed.maxAgeSec * 1000, divergenceBps: config.maxFeedGapBps, firstSeq: Date.now(),
    lookupTables: createTableReader(config.rpcUrl),
    blockhashes: createBlockhashes(config.rpcUrl),
  });
  status.watch({ desk, feed, stream, balances });
  const feedTimers = [setInterval(feed.refresh, config.feed.everySec * 1000)];
  if (second) feedTimers.push(setInterval(second.refresh, config.secondFeed.everySec * 1000));
  const balanceTimer = balances ? setInterval(balances.refresh, BALANCE_MS) : null;

  log("maker_desk_starting", {
    dryRun, signer: dryRun ? null : signingKey.address, pairs: config.pairs.map((p) => p.pair),
  });
  desk.start();
  if (stream.start) stream.start();

  let halted = false;
  /** Stop trading for good, but keep reading balances, so a swap signed just before still shows up. */
  function halt() {
    if (halted) return;
    halted = true;
    feedTimers.forEach(clearInterval);
    // The desk first, so nothing is signed while the socket is closing. The venue drops this
    // desk's prices as soon as it closes.
    desk.stop();
    if (stream.stop) stream.stop();
    log("maker_desk_stopped", desk.status());
  }

  return {
    desk,
    status: status.read,
    halt,
    stop() {
      halt();
      clearInterval(balanceTimer);
    },
  };
}

module.exports = { run, feedsFor, jsonLog };
