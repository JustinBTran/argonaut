// Is this desk set up to trade? Each thing that has to be true, and what to do when it is not.
//
// Worth its own command because most of these fail quietly. A wallet that never held one of the
// tokens, or a key that was never approved, gives a desk that connects, looks healthy, and never fills anything.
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
    say(false, `Could not read your token accounts: ${e.message}`, "Check your network and SOLANA_RPC_URL.");
    return results;
  }
  wanted.forEach((want, i) => {
    const got = accounts[i];
    const label = `${want.symbol} in ${config.wallet}`;
    // Needed even for a token the bot only receives, because a swap cannot pay into nothing.
    if (!got) {
      return say(false, `${label}: this wallet has never held ${want.symbol}`,
        `Send it any amount of ${want.symbol}, which opens an account for it. The bot needs one for both tokens of a pair.`);
    }
    if (got.program !== TOKEN_PROGRAM) return say(false, `${label} is not a standard SPL token account`, "Token-2022 accounts cannot be used.");
    if (got.mint !== want.mint) return say(false, `${label} holds a different token (${got.mint})`, `It must hold ${want.symbol} (${want.mint}).`);
    if (got.state === "frozen") return say(false, `${label} is frozen`, "The token's issuer froze it. Contact them.");
    const units = (n) => shiftDecimal(n.toString(), -want.decimals);
    if (got.owner !== config.wallet) return say(false, `${label} belongs to another wallet now (${got.owner})`, "Use a new trading wallet.");
    // Empty is allowed: a desk may start with one token and buy the other.
    if (got.owner === signer) return say(true, `${label}: the bot can spend ${units(got.spendable)}`);
    if (got.delegate !== signer) {
      return say(false, `${label} has not approved the bot's key`, `Approve ${signer} from that wallet: see "Use a capped key" in the README.`);
    }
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
      say(false, `${p.pair}: nothing to trade with, the bot can spend 0 ${symbols}`, `Send ${symbols} to ${config.wallet}${config.wallet === signer ? "" : " and approve a cap on it"}.`);
    }
  }
  return results;
}

module.exports = { check };
