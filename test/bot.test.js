// The maker bot as somebody would run it: a config file in, a live desk out, talking to a
// stand-in for Hoyena over a real socket. The price feed and the Solana RPC are local servers too.
const { expect } = require("chai");
const fs = require("fs");
const http = require("http");
const { spawnSync } = require("child_process");
const os = require("os");
const path = require("path");
const { createDesk } = require("../src/desk");
const { loadConfig } = require("../src/config");
const { createFeed, watchJumps, decimalString, JUMP_WINDOW_MS } = require("../src/feeds");
const { createBalances, readTokenAccounts, withAccounts, HOLD_MS } = require("../src/chain");
const { createConnection } = require("../src/connection");
const { createKeyFile, loadSigningKey } = require("../src/keys");
const { check } = require("../src/check");
const { signup } = require("../cli");
const { run } = require("../src/run");
const TOKENS = require("../src/tokens").TOKENS.solana;
const { TOKEN_PROGRAM } = require("../src/validate");
const { startVenue, signedBy } = require("./support/venue");
const w3 = require("@solana/web3.js");
const v1 = require("web3-v1");
// The one Solana's library uses, to check this bot's own base58 against.
const bs58 = require(require.resolve("bs58", { paths: [require.resolve("web3-v1")] }));

const OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const PAIR = { chain: "solana", pair: "USDC/IDRX", size: "100" };

const until = async (what, test, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const got = await test();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

const serve = (answer) => new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const out = answer(body ? JSON.parse(body) : null);
      res.writeHead(out ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify(out || {}));
    });
  });
  server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});

const tokenAccount = (mint, amount, { delegate = null, cap = amount, owner = OWNER, state = "initialized" } = {}) => ({
  owner: TOKEN_PROGRAM,
  data: { parsed: { info: {
    mint, owner, state, tokenAmount: { amount: String(amount) },
    ...(delegate ? { delegate, delegatedAmount: { amount: String(cap) } } : {}),
  } } },
});

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "maker-bot-")); });
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let files = 0;
const written = (config) => {
  const file = path.join(dir, `maker-${files += 1}.json`);
  fs.writeFileSync(file, JSON.stringify(config));
  return file;
};

describe("the bot, connected", () => {
  let venue, feed, rpc, bot, signer, pair;
  let rate = "18438";
  let timestamp;
  const apiKey = "test-api-key";

  before(async () => {
    const keyFile = path.join(dir, "live-key.txt");
    createKeyFile(keyFile);
    signer = loadSigningKey(keyFile);
    feed = await serve(() => ({ rates: { "USDC/IDRX": rate }, timestamp }));
    const accounts = [
      tokenAccount(TOKENS.USDC.mint, 50000000n, { owner: signer.address }),
      tokenAccount(TOKENS.IDRX.mint, 900000000n, { owner: signer.address }),
    ];
    rpc = await serve(({ id, method }) => ({
      jsonrpc: "2.0", id,
      result: { context: { slot: 1 }, value: method === "isBlockhashValid" ? true : accounts },
    }));
    venue = await startVenue({ address: signer.address, apiKey });
    const config = await withAccounts(loadConfig(written({
      venueUrl: venue.url, rpcUrl: rpc.url,
      feed: { type: "http", url: feed.url, everySec: 1 }, pairs: [{ ...PAIR, spreadBps: 20 }],
    }), { env: { HOYENA_MAKER_API_KEY: apiKey } }), signer.address);
    [pair] = config.pairs;
    bot = await run(config, { signingKey: signer, log: () => {} });
  });

  after(() => {
    if (bot) bot.stop();
    if (venue) venue.stop();
    for (const s of [feed, rpc]) if (s) { s.server.close(); s.server.closeAllConnections(); }
  });

  const offered = () => venue.offered("USDC/IDRX");

  it("quotes as soon as it connects, at the feed's rate and its own spread", async () => {
    const book = await until("a book", offered);
    expect(book.bids[0].price).to.equal("1.8419562");
    expect(book.asks[0].price).to.equal("1.8456438");
  });

  it("offers no more than its wallet holds", () => {
    // 100 USDC is configured; the wallet has 50.
    expect(offered().asks[0].size).to.equal("50000000");
  });

  // One USDC sold for IDRX, as the transaction would really be laid out.
  const swap = (payTo, { alsoSol = false } = {}) => {
    const user = v1.Keypair.generate().publicKey;
    const [userUsdc, userIdrx, thief] = [1, 2, 3].map(() => v1.Keypair.generate().publicKey);
    const move = (source, mint, destination, authority, amount, decimals) => {
      const data = Buffer.alloc(10);
      data[0] = 12;
      data.writeBigUInt64LE(BigInt(amount), 1);
      data[9] = decimals;
      const at = (key, isWritable, isSigner = false) => ({ pubkey: new v1.PublicKey(key), isWritable, isSigner });
      return new v1.TransactionInstruction({
        programId: new v1.PublicKey(TOKEN_PROGRAM), data,
        keys: [at(source, true), at(mint, false), at(destination, true), at(authority, false, true)],
      });
    };
    const transaction = new v1.VersionedTransaction(v1.MessageV0.compile({
      payerKey: user, recentBlockhash: v1.Keypair.generate().publicKey.toBase58(),
      instructions: [
        move(pair.baseAccount, TOKENS.USDC.mint, payTo === "thief" ? thief : userUsdc, signer.address, "1000000", 6),
        move(userIdrx, TOKENS.IDRX.mint, pair.quoteAccount, user, "1845644", 2),
        ...(alsoSol ? [v1.SystemProgram.transfer({ fromPubkey: new v1.PublicKey(signer.address), toPubkey: thief, lamports: 1 })] : []),
      ],
    }));
    return {
      transaction,
      request: {
        fillId: `f-${payTo}-${alsoSol}`, pair: "USDC/IDRX", side: "asks", price: "1.8456438", size: "1000000",
        counterAmount: "1845644", seq: offered().seq, takerBaseAccount: userUsdc.toBase58(),
        takerQuoteAccount: userIdrx.toBase58(), transaction: Buffer.from(transaction.serialize()).toString("base64"),
      },
    };
  };

  it("signs a swap at its price", async () => {
    const { transaction, request } = swap("user");
    const answer = await venue.ask(request);
    expect(answer.type, answer.reason).to.equal("signature");
    expect(signedBy(signer.address, transaction.message.serialize(), Buffer.from(answer.signature, "base64"))).to.equal(true);
  });

  it("declines one that pays its money to somebody else", async () => {
    const answer = await venue.ask(swap("thief").request);
    expect(answer).to.include({ type: "decline", reason: "outgoing_transfer_goes_somewhere_else" });
  });

  it("declines one that also takes SOL from the trading wallet", async () => {
    const answer = await venue.ask(swap("user", { alsoSol: true }).request);
    expect(answer).to.include({ type: "decline", reason: "another_instruction_can_act_as_the_maker" });
  });

  it("tells its page the same story", () => {
    const now = bot.status();
    expect(now.state).to.equal("quoting");
    expect(now.pairs[0]).to.deep.include({
      live: true, market: "18438", buy: { price: "18419.562", size: "100" },
    });
    expect(now.pairs[0].sell.price).to.equal("18456.438");
    // The signed USDC is held back until the chain shows it gone.
    expect(now.balances.tokens).to.deep.equal([{ symbol: "USDC", amount: "49" }, { symbol: "IDRX", amount: "9000000" }]);
    expect(now.swaps.map((s) => [s.state, s.why])).to.deep.equal([
      ["declined", "The transaction was not the swap agreed"],
      ["declined", "The transaction was not the swap agreed"],
      ["signed", null],
    ]);
    expect(now.swaps[2]).to.deep.include({
      side: "sell", base: { symbol: "USDC", amount: "1" }, quote: { symbol: "IDRX", amount: "18456.44" },
    });
  });

  it("comes back after its feed recovers, without reconnecting", async function () {
    this.timeout(20000);
    timestamp = Date.now() - 60000;
    await until("the pause", () => venue.isPaused("USDC/IDRX"));
    timestamp = undefined;
    rate = "18500";
    expect((await until("the resumed book", offered)).asks[0].price).to.equal("1.85185");
  });

  it("takes its prices down and stays down when it is stopped from its page", async () => {
    bot.halt();
    await until("the prices to go", () => !offered());
    await new Promise((r) => setTimeout(r, 1500));
    expect(offered()).to.equal(null);
    expect(bot.status()).to.include({ state: "stopped" });
    expect(bot.status().pairs[0]).to.include({ live: false, buy: null, sell: null });
  });
});

describe("the desk and what the venue has been told", () => {
  const desk = (over = {}) => {
    const sent = [];
    let up = true;
    let session = null;
    let handler = null;
    let rateNow = "1.6";
    const stream = {
      send: (m) => sent.push(m), connected: () => up,
      onMessage: (fn) => { handler = fn; }, onSession: (fn) => { session = fn; },
    };
    const d = createDesk({
      pairs: [{ pair: "USDC/IDRX", base: "USDC", quote: "IDRX", baseMint: "b", quoteMint: "q",
        baseAccount: "ba", quoteAccount: "qa", size: "1000" }],
      signingKey: { address: "a", sign: async () => "s" }, web3: w3, stream,
      feed: { rate: () => rateNow, ageMs: () => 0 }, setTimer: () => 1, clearTimer: () => {}, ...over,
    });
    return {
      d, sent, types: () => sent.map((m) => m.type), deliver: (m) => handler(m),
      rate: (r) => { rateNow = r; },
      line: (state) => { up = state; if (state && session) session(); },
    };
  };

  it("resumes after the new price, once", () => {
    const t = desk();
    t.d.push(); t.rate(null); t.d.push(); t.d.push(); t.rate("1.7"); t.d.push(); t.d.push();
    expect(t.types()).to.deep.equal(["book", "resume", "pause", "book", "resume", "book"]);
  });

  it("offers nothing while disconnected, and says everything again on the next session", () => {
    const t = desk();
    t.d.start();
    t.line(false);
    t.sent.length = 0;
    t.d.push();
    expect(t.sent).to.deep.equal([]);
    expect(t.d.bookOf("USDC/IDRX")).to.equal(null);
    t.line(true);
    expect(t.types()).to.deep.equal(["book", "resume"]);
  });

  it("repeats a pause that happened while disconnected", () => {
    const t = desk();
    t.d.start();
    t.line(false);
    t.rate(null);
    t.d.push();
    t.sent.length = 0;
    t.line(true);
    expect(t.types()).to.deep.equal(["pause"]);
  });

  it("does not quote from a session that arrives after it was stopped", () => {
    const t = desk();
    t.d.start(); t.d.stop();
    t.sent.length = 0;
    t.line(true);
    expect(t.sent).to.deep.equal([]);
  });

  it("numbers books from where it is told, so a restart is never behind the last run", () => {
    const t = desk({ firstSeq: 5000 });
    t.d.push();
    expect(t.sent[0].seq).to.equal(5001);
  });
});

describe("what the bot believes it can spend", () => {
  const make = () => {
    let clock = 1000;
    let amount = 100n;
    const b = createBalances({
      rpc: "", accounts: ["x"], signer: "me", now: () => clock,
      read: async () => { if (amount === null) throw new Error("down"); return [{ spendable: amount }]; },
    });
    return { b, at: (t) => { clock = t; }, chain: (n) => { amount = n; } };
  };

  it("does not know until it has read, and keeps the last reading when a read fails", async () => {
    const t = make();
    expect(t.b.of("x")).to.equal(null);
    await t.b.refresh();
    t.chain(null);
    await t.b.refresh();
    expect(t.b.of("x")).to.equal(100n);
  });

  it("holds a signed fill until the chain's own reading includes it", async () => {
    const t = make();
    await t.b.refresh();
    t.b.hold("f1", "x", "60");
    expect(t.b.of("x")).to.equal(40n);
    t.at(2000);
    t.b.settle("f1", "confirmed");
    expect(t.b.of("x"), "confirmed, not yet read back").to.equal(40n);
    t.at(2001);
    t.chain(40n);
    await t.b.refresh();
    expect(t.b.of("x")).to.equal(40n);
  });

  it("gives a fill that failed straight back, and one it never hears about eventually", async () => {
    const t = make();
    await t.b.refresh();
    t.b.hold("f1", "x", "60");
    t.b.settle("f1", "reverted");
    expect(t.b.of("x")).to.equal(100n);
    t.b.hold("f2", "x", "60");
    t.at(1000 + HOLD_MS + 1);
    await t.b.refresh();
    expect(t.b.of("x")).to.equal(100n);
  });

  it("counts the smaller of cap and balance, and nothing for a stranger's or frozen account", async () => {
    const accounts = [
      tokenAccount("m", 500n, { delegate: "me", cap: 200n }),
      tokenAccount("m", 100n, { delegate: "me", cap: 200n }),
      tokenAccount("m", 500n, { delegate: "someone" }),
      tokenAccount("m", 500n, { owner: "me" }),
      tokenAccount("m", 500n, { delegate: "me", state: "frozen" }),
    ];
    const fetchFn = async () => ({ ok: true, json: async () => ({ result: { value: [...accounts, null] } }) });
    const got = await readTokenAccounts("http://rpc", ["1", "2", "3", "4", "5", "6"], "me", { fetchFn });
    expect(got.map((a) => a && a.spendable)).to.deep.equal([200n, 100n, 0n, 500n, 0n, null]);
  });
});

describe("price feeds", () => {
  const pairs = [
    { pair: "USDC/IDRX", baseCurrency: "USD", quoteCurrency: "IDR" },
    { pair: "XSGD/IDRX", baseCurrency: "SGD", quoteCurrency: "IDR" },
  ];
  const answering = (body, seen = []) => async (url, opts) => { seen.push({ url, opts }); return { ok: true, json: async () => body }; };

  it("reads Coinbase, and crosses two currencies through the dollar", async () => {
    const f = createFeed({ type: "coinbase", pairs, fetchFn: answering({ data: { rates: { IDR: "18000", SGD: "1.25" } } }) });
    await f.refresh();
    expect(Number(f.rate("USDC/IDRX"))).to.equal(18000);
    expect(Number(f.rate("XSGD/IDRX"))).to.equal(14400);
  });

  it("dates a Pyth rate by when Pyth published it, and sends the key", async () => {
    const seen = [];
    const body = { parsed: [
      { id: "6693afcd49878bbd622e46bd805e7177932cf6ab0b1c91b135d71151b9207433", price: { price: "1800000", expo: -2, publish_time: 100 } },
      { id: "396a969a9c1480fa15ed50bc59149e2c0075a72fe8f458ed941ddec48bdb4918", price: { price: "125", expo: -2, publish_time: 100 } },
    ] };
    let clock = 110000;
    const f = createFeed({ type: "pyth", apiKey: "k", pairs, now: () => clock, fetchFn: answering(body, seen) });
    await f.refresh();
    expect(f.ageMs("USDC/IDRX")).to.equal(10000);
    expect(Number(f.rate("XSGD/IDRX"))).to.equal(14400);
    expect(seen[0].opts.headers.authorization).to.equal("Bearer k");
    clock = 161000;
    expect(f.rate("USDC/IDRX"), "a minute old, as over a weekend").to.equal(null);
  });

  it("stops trusting a source that says it is degraded, or keeps repeating an old rate", async () => {
    const start = 1797969000000;
    let clock = start + 50000;
    let body = { rates: { "USDC/IDRX": "18000" }, timestamp: start + 20000 };
    const f = createFeed({ type: "http", url: "http://x", now: () => clock, fetchFn: async () => ({ ok: true, json: async () => body }) });
    await f.refresh();
    expect(f.ageMs("USDC/IDRX")).to.equal(30000);
    body = { rates: { "USDC/IDRX": "99999" }, degraded: true };
    clock = start + 60000;
    await f.refresh();
    expect(f.rate("USDC/IDRX")).to.equal("18000");
    expect(f.ageMs("USDC/IDRX")).to.equal(40000);
  });

  describe("from somebody else's API", () => {
    const api = async (options, answer, on = pairs) => {
      const seen = [];
      const logged = [];
      const f = createFeed({
        type: "http", key: "s&cret", pairs: on, now: () => 1797969500000, log: (e, x) => logged.push(x.err), ...options,
        fetchFn: async (url, opts) => { seen.push({ url, headers: opts.headers }); return { ok: true, json: async () => answer(url) }; },
      });
      await f.refresh();
      return { f, seen, logged };
    };

    it("asks for each pair by its currencies, and puts the key where it is wanted", async () => {
      const { f, seen } = await api(
        { url: "https://x/{BASE}/{QUOTE}?k={KEY}", path: "data.0.rate", headers: { authorization: "Bearer {KEY}" } },
        (url) => ({ data: [{ rate: url.includes("SGD") ? "14400.5" : 18000 }] }),
      );
      expect(Number(f.rate("USDC/IDRX"))).to.equal(18000);
      expect(Number(f.rate("XSGD/IDRX"))).to.equal(14400.5);
      expect(seen.map((s) => s.url)).to.deep.equal(["https://x/USD/IDR?k=s%26cret", "https://x/SGD/IDR?k=s%26cret"]);
      expect(seen[0].headers.authorization).to.equal("Bearer s&cret");
    });

    it("crosses rates given per dollar, asking once when one answer holds them all", async () => {
      const { f, seen } = await api({ url: "https://x/latest", path: "rates.{CURRENCY}" }, () => ({ rates: { IDR: 18000, SGD: 1.25 } }));
      expect(Number(f.rate("USDC/IDRX"))).to.equal(18000);
      expect(Number(f.rate("XSGD/IDRX"))).to.equal(14400);
      expect(seen).to.have.length(1);
    });

    it("takes the source's own time in seconds, milliseconds or as a date", async () => {
      for (const t of [1797969475, 1797969475000, "1797969475", new Date(1797969475000).toISOString()]) {
        const { f } = await api({ url: "https://x", path: "rates.{CURRENCY}", timePath: "t" }, () => ({ t, rates: { IDR: 1, SGD: 1 } }));
        expect(f.ageMs("USDC/IDRX"), String(t)).to.equal(25000);
      }
    });

    it("says what is missing rather than quoting from nothing", async () => {
      const { f, logged } = await api({ url: "https://x", path: "rates.{CURRENCY}" }, () => ({ rates: { IDR: 0 } }));
      expect(f.rate("USDC/IDRX")).to.equal(null);
      expect(logged[0]).to.match(/no rate at "rates\.(IDR|SGD)"/);
    });

    it("treats two dollar tokens as equal, without asking for USD in USD", async () => {
      const dollars = [{ pair: "USDC/USDT", baseCurrency: "USD", quoteCurrency: "USD" }];
      const { f, seen } = await api({ url: "https://x/{BASE}/{QUOTE}", path: "rate" }, () => ({}), dollars);
      expect(f.rate("USDC/USDT")).to.equal("1");
      expect(seen).to.have.length(0);
    });
  });

  it("writes small and large rates as plain decimals", () => {
    expect(decimalString(0.0000543)).to.equal("0.000054300000");
    expect(Number(decimalString(18414.3399))).to.equal(18414.3399);
    expect(() => decimalString(0)).to.throw(/usable/);
    expect(() => decimalString(NaN)).to.throw(/usable/);
  });
});

describe("the maker.json file", () => {
  const load = (over) => loadConfig(written({ feed: { type: "coinbase" }, pairs: [PAIR], ...over }), { env: {} });

  it("turns token names and whole amounts into mints and base units", () => {
    const c = load();
    expect(c.pairs[0]).to.include({ baseMint: TOKENS.USDC.mint, quoteDecimals: 2, size: "100000000" });
    expect(c.pairs[0]).to.include({ chain: "solana", sides: "both", spreadBps: 20 });
    expect([c.feed.type, c.secondFeed, c.maxJumpBps]).to.deep.equal(["coinbase", null, 50]);
  });

  for (const [name, over, message] of [
    ["a misspelled setting", { spreadBsp: 5 }, /unknown setting "spreadBsp"/],
    ["a token it does not know", { pairs: [{ ...PAIR, pair: "USDC/CADD" }] }, /CADD is not a token/],
    ["a wallet that is not an address", { wallet: "YOUR_WALLET" }, /address of the wallet/],
    ["a size as a number", { pairs: [{ ...PAIR, size: 100 }] }, /in quotes/],
    ["a size of nothing", { pairs: [{ ...PAIR, size: "0" }] }, /not an amount/],
    ["more decimals than the token has", { pairs: [{ ...PAIR, size: "1.0000001" }] }, /not an amount/],
    ["no rate source", { feed: undefined }, /needs a feed/],
    ["a path that would give every pair one rate", { feed: { type: "http", url: "https://x", path: "rate" } }, /must use \{CURRENCY\}/],
    ["placeholders with no path", { feed: { type: "http", url: "https://x/{BASE}/{QUOTE}" } }, /needs a path/],
    ["a key it was not given", { feed: { type: "http", url: "https://x?k={KEY}" } }, /set RATE_API_KEY/],
    ["a url for a source that has its own", { feed: { type: "pyth", url: "https://x" } }, /only for a source of type "http"/],
    ["a rate that is too old before it is read again", { feed: { type: "coinbase", everySec: 60, maxAgeSec: 60 } }, /more than everySec/],
    ["no pairs", { pairs: [] }, /at least one pair/],
    ["a pair listed twice", { pairs: [PAIR, PAIR] }, /twice/],
    ["a zero spread", { pairs: [{ ...PAIR, spreadBps: 0 }] }, /spreadBps/],
    ["a pair with no chain", { pairs: [{ ...PAIR, chain: undefined }] }, /chain should be one of solana/],
    ["a chain it cannot trade on", { pairs: [{ ...PAIR, chain: "base" }] }, /chain should be one of solana/],
    ["a side it does not know", { pairs: [{ ...PAIR, sides: "ask" }] }, /both, buy, sell/],
    ["a looser jump check", { maxJumpBps: 51 }, /at most 50/],
    ["one source checked against itself", { secondFeed: { type: "coinbase" } }, /same source/],
  ]) it(`refuses ${name}`, () => expect(() => load(over)).to.throw(message));

  it("accepts the example file for a dry run, once it has a rate source", () => {
    const example = JSON.parse(fs.readFileSync(path.join(__dirname, "../argonaut.example.json"), "utf8"));
    expect(() => load(example)).to.throw(/feed.url should be the web address/);
    example.feed = { type: "coinbase" };
    expect(load(example).pairs[0].pair).to.equal("XSGD/USDC");
  });
});

describe("the connection", () => {
  it("gives up on a venue that has gone quiet, and dials again", async () => {
    const { WebSocketServer } = require("ws");
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => wss.on("listening", r));
    let dials = 0;
    wss.on("connection", () => { dials += 1; });
    const c = createConnection({
      url: `ws://127.0.0.1:${wss.address().port}`, apiKey: "k", signingKey: {}, silenceMs: 60, retryMinMs: 10,
    });
    try {
      c.start();
      await until("a second dial", () => dials >= 2);
      expect(c.connected(), "an open socket is not an accepted session").to.equal(false);
    } finally {
      c.stop();
      for (const s of wss.clients) s.terminate();
      wss.close();
    }
  });
});

describe("checking a setup", () => {
  const config = (over, wallet = "bot") => ({ ...withFakeAccounts(loadConfig(written({ feed: { type: "coinbase" }, secondFeed: { type: "http", url: "http://x" }, pairs: [{ ...PAIR, ...over }] }), { env: {} })), wallet });
  const withFakeAccounts = (c) => ({ ...c, pairs: c.pairs.map((p) => ({ ...p, baseAccount: "ba", quoteAccount: "qa" })) });
  const feeds = (a, b) => ({ feed: { refresh() {}, rate: () => a }, second: { refresh() {}, rate: () => b } });
  const account = (over) => ({
    program: TOKEN_PROGRAM, mint: TOKENS.USDC.mint, owner: "bot", delegate: null, state: "initialized",
    balance: 5000000n, cap: 0n, spendable: 5000000n, ...over,
  });
  const idrx = (over) => account({ mint: TOKENS.IDRX.mint, ...over });
  const failures = async (accounts, f = feeds("1.8", "1.8"), over = {}) =>
    (await check(config(over), { signer: "bot", feeds: f, readAccounts: async () => accounts })).filter((r) => !r.ok).map((r) => r.what);

  it("passes one that is ready, and says what the bot can spend", async () => {
    const all = await check(config(), { signer: "bot", feeds: feeds("1.8", "1.8"), readAccounts: async () => [account(), idrx()] });
    expect(all.every((r) => r.ok)).to.equal(true);
    expect(all[0].what).to.include("18000");
    expect(all[2].what).to.equal("USDC in bot: the bot can spend 5");
  });

  it("passes a capped key, once the wallet has approved it", async () => {
    const capped = (over) => ({ owner: OWNER, delegate: "bot", cap: 3000000n, spendable: 3000000n, ...over });
    const run = (over) => check(config({}, OWNER), {
      signer: "bot", feeds: feeds("1.8", "1.8"), readAccounts: async () => [account(capped(over)), idrx(capped())],
    });
    expect((await run()).map((r) => r.ok)).to.not.include(false);
    expect((await run())[2].what).to.include("can spend 3 (balance 5, cap 3)");
    expect((await run({ delegate: null })).find((r) => !r.ok).what).to.match(/has not approved/);
  });

  for (const [name, bad, message] of [
    ["a token the wallet has never held", null, /never held USDC/],
    ["an account for another token", account({ mint: "other" }), /different token/],
    ["an account signed over to somebody else", account({ owner: OWNER }), /another wallet/],
    ["a frozen account", account({ state: "frozen" }), /frozen/],
  ]) it(`catches ${name}`, async () => expect((await failures([bad, idrx()]))[0]).to.match(message));

  it("catches having nothing to trade, a missing rate, and feeds that disagree", async () => {
    expect(await failures([account({ spendable: 0n }), idrx({ spendable: 0n })])).to.have.length(1);
    expect(await failures([account(), idrx({ spendable: 0n })], undefined, { sides: "buy" }), "buying needs IDRX").to.have.length(1);
    expect(await failures([account(), idrx({ spendable: 0n })], undefined, { sides: "sell" })).to.have.length(0);
    expect((await failures([account(), idrx()], feeds(null, "1.8")))[0]).to.match(/no rate/);
    expect((await failures([account(), idrx()], feeds("1.8", "1.9")))[0]).to.match(/bps apart/);
  });
});

describe("a rate that jumps", () => {
  const watch = () => {
    let clock = 0;
    let rate = "1.0";
    const f = watchJumps({ refresh: async () => {}, rate: () => rate, ageMs: () => 0 }, [{ pair: "P" }], { now: () => clock });
    return { f, read: async (at, r) => { clock = at; rate = r; await f.refresh(); return f.jumped("P"); }, at: (t) => { clock = t; } };
  };
  const MIN = 60000;

  it("is caught, and trusted again only once it has held for the whole window", async () => {
    const t = watch();
    expect(await t.read(0, "1.0")).to.equal(false);
    expect(await t.read(3000, "1.005"), "exactly at the limit").to.equal(false);
    expect(await t.read(6000, "1.0051")).to.equal(true);
    expect(await t.read(6000 + JUMP_WINDOW_MS - 1, "1.0052")).to.equal(true);
    expect(await t.read(6000 + JUMP_WINDOW_MS, "1.0052")).to.equal(false);
  });

  it("is caught downwards, and when it is a slide of small steps", async () => {
    const t = watch();
    await t.read(0, "1.0");
    expect(await t.read(MIN, "0.997")).to.equal(false);
    expect(await t.read(2 * MIN, "0.994")).to.equal(true);
  });

  it("is caught across a gap in the feed", async () => {
    const t = watch();
    await t.read(0, "1.0");
    await t.read(MIN, null);
    expect(await t.read(60 * MIN, "1.02")).to.equal(true);
  });

  it("is not confused with a slow drift", async () => {
    const t = watch();
    for (let i = 0; i <= 60; i += 1) expect(await t.read(i * MIN, String(1 + i * 0.0008))).to.equal(false);
  });
});

describe("what a maker can set for each pair", () => {
  const make = (over = {}, feed = {}) => {
    const sent = [];
    const d = createDesk({
      pairs: [{ pair: "USDC/IDRX", base: "USDC", quote: "IDRX", baseMint: "b", quoteMint: "q",
        baseAccount: "ba", quoteAccount: "qa", size: "1000", ...over }],
      signingKey: { address: "a", sign: async () => "s" }, web3: w3, setTimer: () => 1, clearTimer: () => {},
      stream: { send: (m) => sent.push(m), connected: () => true, onMessage: () => {} },
      feed: { rate: () => "2", ageMs: () => 0, ...feed },
    });
    return { d, sent };
  };

  it("quotes both sides, or only the one asked for", () => {
    const shown = (sides) => { const { d } = make({ sides }); d.push(); const b = d.bookOf("USDC/IDRX"); return [b.bids.length, b.asks.length]; };
    expect(shown("both")).to.deep.equal([1, 1]);
    expect(shown("buy")).to.deep.equal([1, 0]);
    expect(shown("sell")).to.deep.equal([0, 1]);
  });

  it("uses the pair's own spread", () => {
    const { d } = make({ spreadBps: 100 });
    d.push();
    expect([d.bookOf("USDC/IDRX").bids[0].price, d.bookOf("USDC/IDRX").asks[0].price]).to.deep.equal(["1.99", "2.01"]);
  });

  it("names the chain on what it sends, and declines a request for another", async () => {
    const { d, sent } = make();
    d.push();
    expect(sent.map((m) => m.chain)).to.deep.equal(["solana", "solana"]);
    const answer = await d.onSignRequest({ fillId: "f", pair: "USDC/IDRX", chain: "base", side: "asks" });
    expect(answer.reason).to.equal("wrong_chain");
  });

  it("withdraws its price when the rate jumps", () => {
    let jumped = false;
    const { d, sent } = make({}, { jumped: () => jumped });
    d.push();
    jumped = true;
    d.push();
    expect(sent.at(-1).type).to.equal("pause");
    expect(d.pausedFor("USDC/IDRX")).to.equal("rate_jumped");
  });
});

describe("the wallet a maker brings", () => {
  // Made with Solana's own library, so the address and the export are not this bot's arithmetic.
  const wallet = v1.Keypair.generate();
  const exported = bs58.encode(wallet.secretKey);
  const keyFile = (text) => { const f = path.join(dir, `key-${files += 1}.txt`); fs.writeFileSync(f, text); return f; };

  it("is read from the text a wallet app exports, or from a Solana key file", () => {
    for (const text of [exported, `${exported}\n`, JSON.stringify([...wallet.secretKey])]) {
      expect(loadSigningKey(keyFile(text)).address).to.equal(wallet.publicKey.toBase58());
    }
  });

  it("is refused when it is unusable, without repeating any of it", () => {
    const damaged = [...wallet.secretKey]; damaged[40] ^= 1;
    const words = "abandon ability able about above absent absorb abstract absurd abuse access accident";
    for (const [text, message] of [
      ["", /is empty/], [words, /recovery phrase/], [exported.slice(0, -4), /should hold a wallet's private key/],
      [JSON.stringify(damaged), /damaged/], [JSON.stringify([...wallet.secretKey]).slice(0, -1), /should hold/],
      [`"${exported}"`, /should hold/], [wallet.publicKey.toBase58(), /should hold/],
    ]) {
      let said = "";
      try { loadSigningKey(keyFile(text)); } catch (e) { said = e.message; }
      expect(said).to.match(message);
      if (text) expect(said).to.not.include(text.slice(0, 12));
    }
  });

  it("has its token accounts found where every wallet app keeps them", async () => {
    const config = loadConfig(written({ feed: { type: "coinbase" }, pairs: [PAIR] }), { env: {} });
    const expected = (owner, mint) => v1.PublicKey.findProgramAddressSync(
      [new v1.PublicKey(owner).toBuffer(), new v1.PublicKey(TOKEN_PROGRAM).toBuffer(), new v1.PublicKey(mint).toBuffer()],
      new v1.PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"))[0].toBase58();
    const me = wallet.publicKey.toBase58();
    const own = await withAccounts(config, me);
    expect([own.wallet, own.pairs[0].baseAccount, own.pairs[0].quoteAccount])
      .to.deep.equal([me, expected(me, TOKENS.USDC.mint), expected(me, TOKENS.IDRX.mint)]);
    // With a capped key, the tokens are in the wallet that approved it.
    const capped = await withAccounts({ ...config, wallet: OWNER }, me);
    expect(capped.pairs[0].baseAccount).to.equal(expected(OWNER, TOKENS.USDC.mint));
    expect(signup(capped, me)).to.deep.include({ signingKey: me, accounts: { USDC: expected(OWNER, TOKENS.USDC.mint), IDRX: expected(OWNER, TOKENS.IDRX.mint) } });
  });

  it("never signs a transaction dressed as a challenge", () => {
    const signer = loadSigningKey(keyFile(exported));
    // The shortest message Solana accepts: a header, one key, a blockhash and no instructions.
    const smallest = new v1.TransactionMessage({ payerKey: wallet.publicKey, recentBlockhash: OWNER, instructions: [] }).compileToLegacyMessage().serialize();
    expect(smallest.length).to.be.above(64);
    for (const bad of ["x".repeat(65), smallest.toString("latin1"), "\u0001\u0000", "", null, { length: 5 }]) {
      expect(() => signer.signChallenge(bad)).to.throw(/not a challenge/);
    }
  });
});

describe("a dry run", () => {
  it("shows prices with no key, wallet or API key", async () => {
    const feed = await serve(() => ({ rates: { "USDC/IDRX": "18438" } }));
    const config = loadConfig(written({ feed: { type: "http", url: feed.url }, pairs: [PAIR] }), { env: {} });
    const shown = [];
    const bot = await run(config, { signingKey: null, dryRun: true, log: (event, fields) => shown.push({ event, ...fields }) });
    try {
      expect(shown.find((s) => s.event === "would_quote")).to.deep.include({ pair: "USDC/IDRX", buy: { price: "18419.562", size: "100" } });
    } finally { bot.stop(); feed.server.close(); feed.server.closeAllConnections(); }
  });
});

describe("the command line", () => {
  const cli = (home, ...args) => spawnSync(process.execPath, [path.join(__dirname, "../cli.js"), ...args], { cwd: home, encoding: "utf8" });
  let home;
  beforeEach(() => { home = fs.mkdtempSync(path.join(dir, "home-")); });
  const key = () => path.join(home, "argonaut-key.txt");

  it("starts with settings and an empty, private key file, and overwrites neither", () => {
    fs.writeFileSync(key(), "mine");
    expect(cli(home, "init").status).to.equal(0);
    expect(fs.readFileSync(key(), "utf8")).to.equal("mine");
    expect(cli(home, "init").stderr).to.match(/already exists/);
    fs.rmSync(key()); fs.rmSync(path.join(home, "argonaut.json"));
    cli(home, "init");
    expect(fs.readFileSync(key(), "utf8")).to.equal("");
    if (process.platform !== "win32") expect(fs.statSync(key()).mode & 0o77).to.equal(0);
  });

  it("makes a capped key only where there is no key yet", () => {
    cli(home, "init");
    fs.writeFileSync(path.join(home, "argonaut.json"), JSON.stringify({ feed: { type: "coinbase" }, pairs: [PAIR] }));
    expect(cli(home, "signup").stderr).to.match(/is empty/);
    const made = cli(home, "capped-key");
    const address = /address: (\S+)/.exec(made.stdout)[1];
    expect(loadSigningKey(key()).address).to.equal(address);
    expect(JSON.parse(cli(home, "signup").stdout).signingKey).to.equal(address);
    expect(cli(home, "capped-key").stderr).to.match(/refusing to overwrite/);
    expect(loadSigningKey(key()).address).to.equal(address);
  });
});
