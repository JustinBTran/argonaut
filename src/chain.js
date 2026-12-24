// Everything the desk asks Solana: lookup tables, whether a blockhash is still good, and balances.
"use strict";

const w3 = require("@solana/web3.js");
const { TOKEN_PROGRAM, ASSOCIATED_TOKEN_PROGRAM } = require("./validate");

/** Reads what a transaction's lookup tables really contain. The desk must never take these from
 *  the counterparty, so this is how it gets them. */
function createTableReader(rpc) {
  const cache = new Map();
  return {
    read: async (tx) => {
      const parsed = typeof tx === "string"
        ? w3.VersionedTransaction.deserialize(Buffer.from(tx, "base64"))
        : tx;
      const out = {};
      for (const l of parsed.message.addressTableLookups || []) {
        const address = l.accountKey.toBase58();
        if (!cache.has(address)) {
          const res = await new w3.Connection(rpc, "confirmed").getAddressLookupTable(new w3.PublicKey(address));
          if (!res.value) throw new Error(`lookup table ${address} could not be read`);
          cache.set(address, res.value.state.addresses.map((a) => a.toBase58()));
        }
        out[address] = cache.get(address);
      }
      return out;
    },
  };
}

/**
 * Can the chain still accept a message bound to this blockhash?
 *
 * Asked of the chain, because the chain is the only thing that knows. This used to keep a short
 * list of blockhashes it had seen and treat membership as the answer, which was wrong in a way
 * that cost every fill: the list only grew when a fill arrived, so a desk that had just started
 * held exactly one entry -- whatever was newest the instant the first fill landed. Solana mints a
 * blockhash roughly every 400ms, so the venue's blockhash was never that one string, and the desk
 * declined honest fills while reporting them as stale. Measured against mainnet, a fill it refused
 * that way had a blockhash `isBlockhashValid` said was good.
 *
 * FAILS OPEN, and deliberately. The two mistakes do not cost the same:
 *
 *   - Declining a live fill loses the trade, marks the desk down with the venue, and counts
 *     toward the breaker that stops it being asked at all.
 *   - Signing a dead one costs nothing. An expired blockhash is expired for good -- they do not
 *     come back -- so the transaction can never execute and the signature is inert.
 *
 * So when the answer cannot be had, the fill goes through. A desk that refuses whenever its RPC
 * is unreachable goes quiet during exactly the moments its liquidity is worth most, and buys
 * nothing with the silence.
 *
 * Answers cache well: valid ones only for a moment, because validity ends; invalid ones for as
 * long as the desk runs, because nothing makes a dead blockhash live again.
 */
function createBlockhashes(rpc, { ttlMs = 2000 } = {}) {
  const dead = new Set();
  const live = new Map();
  return {
    valid: async (blockhash) => {
      const key = String(blockhash);
      if (dead.has(key)) return false;
      const cached = live.get(key);
      if (cached !== undefined && Date.now() - cached < ttlMs) return true;
      const res = await new w3.Connection(rpc, "confirmed").isBlockhashValid(key, { commitment: "confirmed" });
      const ok = res === true || (res && res.value === true);
      if (ok) live.set(key, Date.now());
      else dead.add(key);
      return ok;
    },
  };
}

async function rpcCall(rpc, method, params, { fetchFn = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const res = await fetchFn(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`rpc answered HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`rpc: ${body.error.message || JSON.stringify(body.error)}`);
  return body.result;
}

/** Where a wallet keeps a token: the one address every wallet app uses for it. */
async function tokenAccountOf(owner, mint) {
  const seeds = [owner, TOKEN_PROGRAM, mint].map((a) => new w3.PublicKey(a).toBytes());
  const [address] = await w3.PublicKey.findProgramAddress(seeds, new w3.PublicKey(ASSOCIATED_TOKEN_PROGRAM));
  return address.toBase58();
}

/** The settings with each pair's token accounts filled in, from the wallet that holds the tokens. */
async function withAccounts(config, signer) {
  const owner = config.wallet || signer;
  const pairs = await Promise.all(config.pairs.map(async (p) => ({
    ...p, baseAccount: await tokenAccountOf(owner, p.baseMint), quoteAccount: await tokenAccountOf(owner, p.quoteMint),
  })));
  return { ...config, wallet: owner, pairs };
}

/**
 * Token accounts as the chain has them now, in the order asked for. Null for one that is not there.
 *
 * `spendable` is what `signer` can move, which is not the balance: a capped delegate can spend up
 * to what is left of its cap, and a key that is neither the owner nor the delegate can spend none.
 */
async function readTokenAccounts(rpc, addresses, signer, opts) {
  const result = await rpcCall(rpc, "getMultipleAccounts",
    [addresses, { encoding: "jsonParsed", commitment: "confirmed" }], opts);
  if (!result || !Array.isArray(result.value) || result.value.length !== addresses.length) {
    throw new Error("rpc answered with something other than the accounts asked for");
  }
  return result.value.map((account, i) => {
    if (!account) return null;
    const info = account.data && account.data.parsed && account.data.parsed.info;
    if (!info || !info.tokenAmount) throw new Error(`${addresses[i]} is not a token account`);
    const balance = BigInt(info.tokenAmount.amount);
    const cap = info.delegate && info.delegatedAmount ? BigInt(info.delegatedAmount.amount) : 0n;
    let spendable = 0n;
    if (info.owner === signer) spendable = balance;
    else if (info.delegate === signer) spendable = cap < balance ? cap : balance;
    return {
      address: addresses[i], program: account.owner, mint: info.mint, owner: info.owner,
      delegate: info.delegate || null, state: info.state, balance, cap,
      spendable: info.state === "frozen" ? 0n : spendable,
    };
  });
}

// Past a blockhash's life, about a minute, a signed fill can no longer land.
const HOLD_MS = 120000;

/**
 * What the desk can pay out, less what it has already signed away.
 *
 * `of` answers null until the first successful read, and the last known figure after that. A signed
 * fill is held against the balance until the venue reports it: released at once if it failed, and
 * on the next read of the chain if it went through, because until then the reading still includes it.
 */
function createBalances({ rpc, accounts, signer, read = readTokenAccounts, log = () => {}, now = Date.now }) {
  const list = [...new Set(accounts)];
  const spendable = new Map();
  const holds = new Map();
  let readAt = null;

  return {
    ageMs: () => (readAt === null ? null : now() - readAt),
    async refresh() {
      const startedAt = now();
      try {
        const got = await read(rpc, list, signer);
        got.forEach((a, i) => spendable.set(list[i], a ? a.spendable : 0n));
        readAt = startedAt;
        for (const [id, h] of holds) {
          const landed = h.settledAt !== null && h.settledAt < startedAt;
          if (landed || startedAt - h.at > HOLD_MS) holds.delete(id);
        }
      } catch (e) {
        log("maker_desk_balance_read_failed", { err: e.message });
      }
    },
    of(account) {
      if (!spendable.has(account)) return null;
      let left = spendable.get(account);
      for (const h of holds.values()) if (h.account === account) left -= h.amount;
      return left > 0n ? left : 0n;
    },
    hold(fillId, account, amount) {
      holds.set(fillId, { account, amount: BigInt(amount), at: now(), settledAt: null });
    },
    release: (fillId) => { holds.delete(fillId); },
    settle(fillId, status) {
      const h = holds.get(fillId);
      if (!h) return;
      if (status === "confirmed") h.settledAt = now();
      else holds.delete(fillId);
    },
  };
}

module.exports = { createTableReader, createBlockhashes, createBalances, readTokenAccounts, withAccounts, rpcCall, HOLD_MS };
