// Is this desk set up to trade? Each thing that has to be true, and what to do when it is not.
//
// Worth its own command because most of these fail quietly. A key that was never approved, or an
// account for the wrong token, gives a desk that connects, looks healthy, and never fills anything.
"use strict";

const { TOKEN_PROGRAM } = require("./validate");
const { readTokenAccounts } = require("./chain");
const { feedsFor } = require("./run");
const { shiftDecimal } = require("./prices");

async function check(config, { signer, readAccounts = readTokenAccounts, feeds = feedsFor(config, () => {}) }) {
  const results = [];
  const say = (ok, what, fix = null) => results.push({ ok, what, fix: ok ? null : fix });

  await Promise.all([feeds.feed.refresh(), feeds.second && feeds.second.refresh()]);
  for (const p of config.pairs) {
    const human = (rate) => shiftDecimal(rate, p.baseDecimals - p.quoteDecimals);
    const first = feeds.feed.rate(p.pair);
    say(!!first, first ? `${p.pair}: ${config.feed.type} says 1 ${p.base} is worth ${human(first)} ${p.quote}` : `${p.pair}: no rate from ${config.feed.type}`,
      "Check the feed settings and your network. Without a rate the desk will not quote.");
    if (!feeds.second) continue;
    const second = feeds.second.rate(p.pair);
    const gap = first && second ? Math.abs(Number(first) / Number(second) - 1) * 10000 : null;
    say(gap !== null && gap <= config.maxFeedGapBps,
      second ? `${p.pair}: ${config.secondFeed.type} says ${human(second)}${gap === null ? "" : `, ${gap.toFixed(0)} bps apart`}`
        : `${p.pair}: no rate from ${config.secondFeed.type}`,
      `The desk stops quoting while its feeds are more than ${config.maxFeedGapBps} bps apart or one is missing.`);
  }

  const wanted = config.pairs.flatMap((p) => [
    { address: p.baseAccount, symbol: p.base, mint: p.baseMint, decimals: p.baseDecimals },
    { address: p.quoteAccount, symbol: p.quote, mint: p.quoteMint, decimals: p.quoteDecimals },
  ]).filter((a, i, all) => all.findIndex((b) => b.address === a.address) === i);
  let accounts;
  try {
    accounts = await readAccounts(config.rpcUrl, wanted.map((a) => a.address), signer);
  } catch (e) {
    say(false, `Could not read your token accounts: ${e.message}`, "Check the account addresses and SOLANA_RPC_URL.");
    return results;
  }
  wanted.forEach((want, i) => {
    const got = accounts[i];
    const label = `${want.symbol} account ${want.address}`;
    if (!got) return say(false, `${label} does not exist`, `Create a ${want.symbol} token account and send inventory to it.`);
    if (got.program !== TOKEN_PROGRAM) return say(false, `${label} is not a standard SPL token account`, "Token-2022 accounts cannot be used.");
    if (got.mint !== want.mint) return say(false, `${label} holds a different token (${got.mint})`, `It must hold ${want.symbol} (${want.mint}).`);
    if (got.state === "frozen") return say(false, `${label} is frozen`, "The token's issuer froze it. Contact them.");
    if (got.owner === signer) {
      return say(false, `${label} is owned by the bot's own key`,
        "It would work, but a leaked key could take everything. Hold the funds in another wallet and approve this key for a capped amount.");
    }
    if (got.delegate !== signer) {
      return say(false, `${label} has not approved this bot's key`, `Approve ${signer} from the owner wallet: see "Approve a spending cap" in the README.`);
    }
    const units = (n) => shiftDecimal(n.toString(), -want.decimals);
    // Empty is allowed: a desk may start with one token and buy the other.
    return say(true, `${label}: the bot can spend ${units(got.spendable)} (balance ${units(got.balance)}, cap ${units(got.cap)})`);
  });
  // Selling pays out the first token and buying pays out the second, so a desk told to do only one
  // of them needs that one funded.
  const empty = (address) => {
    const a = accounts[wanted.findIndex((w) => w.address === address)];
    return !!a && a.spendable === 0n;
  };
  for (const p of config.pairs) {
    const paysFrom = [p.sides !== "buy" && [p.base, p.baseAccount], p.sides !== "sell" && [p.quote, p.quoteAccount]].filter(Boolean);
    if (paysFrom.every(([, account]) => empty(account))) {
      const symbols = paysFrom.map(([symbol]) => symbol).join(" or ");
      say(false, `${p.pair}: nothing to trade with, the bot can spend 0 ${symbols}`, `Send ${symbols} to its account and approve a cap on it.`);
    }
  }
  return results;
}

module.exports = { check };
