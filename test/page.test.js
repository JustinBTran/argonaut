// The bot's page, and everything on this computer or the web that should not be able to use it.
const { expect } = require("chai");
const http = require("http");
const { createStatus, KEEP_SWAPS } = require("../src/status");
const { startPage } = require("../src/page");

describe("the page's server", () => {
  let page, port, key, halts;
  before(async () => {
    halts = 0;
    page = await startPage({ port: 0, status: () => ({ state: "quoting" }), halt: () => { halts += 1; } });
    const url = new URL(page.url);
    port = Number(url.port);
    key = url.hash.slice(1);
  });
  after(() => page.close());

  const ask = (path, { method = "GET", headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let body = "";
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ code: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
  const authorization = () => `Bearer ${key}`;

  it("gives the page to anyone here, and its contents only to the link's holder", async () => {
    expect((await ask("/")).body).to.include("<title>Argonaut</title>");
    expect((await ask("/status")).code).to.equal(401);
    expect((await ask("/status", { headers: { authorization: `${authorization()}x` } })).code).to.equal(401);
    const good = await ask("/status", { headers: { authorization: authorization() } });
    expect(JSON.parse(good.body)).to.deep.equal({ state: "quoting" });
  });

  it("stops the bot only for the link's holder, and only when asked to", async () => {
    await ask("/stop", { method: "POST" });
    await ask("/stop", { headers: { authorization: authorization() } });
    expect(halts).to.equal(0);
    expect((await ask("/stop", { method: "POST", headers: { authorization: authorization() } })).code).to.equal(200);
    expect(halts).to.equal(1);
  });

  it("does not answer to another site's name, even with the key", async () => {
    for (const host of ["evil.example", `evil.example:${port}`, "127.0.0.1", `127.0.0.1:${port + 1}`]) {
      const res = await ask("/status", { headers: { host, authorization: authorization() } });
      expect(res.code, host).to.equal(403);
    }
  });

  it("never lets another site read it, frame it, or ask with the key", async () => {
    const asked = await ask("/stop", { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-headers": "authorization" } });
    for (const res of [asked, await ask("/")]) {
      expect(Object.keys(res.headers).filter((h) => h.startsWith("access-control"))).to.deep.equal([]);
      expect(res.headers["content-security-policy"]).to.include("frame-ancestors 'none'");
    }
    expect(asked.code).to.equal(404);
  });

  it("serves its own files and nothing else in the folder", async () => {
    for (const path of ["/page.css", "/page.js", "/icon.svg"]) expect((await ask(path)).code, path).to.equal(200);
    for (const path of ["/../argonaut-key.txt", "/%2e%2e/package.json", "/constructor", "//"]) expect((await ask(path)).code, path).to.equal(404);
  });

  it("listens on this computer only, and moves over if its port is taken", async () => {
    const second = await startPage({ port, status: () => ({}), halt: () => {} });
    try {
      const url = new URL(second.url);
      expect(url.hostname).to.equal("127.0.0.1");
      expect(Number(url.port)).to.not.equal(port);
      expect(url.hash.slice(1)).to.not.equal(key);
    } finally { second.close(); }
  });
});

describe("what the page is told", () => {
  const pair = {
    pair: "USDC/IDRX", base: "USDC", quote: "IDRX", baseDecimals: 6, quoteDecimals: 2,
    baseAccount: "ba", quoteAccount: "qa", sides: "both", spreadBps: 20,
  };
  const setup = ({ why = null, up = true, rate = () => "1.8" } = {}) => {
    let clock = 1000;
    const t = { why, up };
    t.s = createStatus({ config: { pairs: [pair], wallet: "w", apiKey: "secret-1", rpcUrl: "https://rpc/secret-2" }, now: () => clock });
    t.s.watch({
      desk: {
        pausedFor: () => t.why,
        bookOf: () => ({ bids: [{ price: "1.79", size: "1000000" }], asks: [] }),
      },
      feed: { rate }, stream: { connected: () => t.up }, balances: { of: () => null, ageMs: () => null },
    });
    t.at = (ms) => { clock = ms; };
    return t;
  };

  it("explains a pause without repeating a source's own error, which can hold a key", () => {
    const t = setup({ why: "feed_threw_https://x?key=secret-3", rate: () => { throw new Error("secret-3"); } });
    expect(t.s.read()).to.include({ state: "paused" });
    expect(t.s.read().pairs[0].why).to.equal("The rate could not be used. The log says why.");
    expect(JSON.stringify(t.s.read())).to.not.include("secret");
  });

  it("does not claim to be quoting while disconnected, or while its prices are refused", () => {
    const t = setup();
    expect(t.s.read()).to.include({ state: "quoting" });
    t.s.note("maker_desk_book_rejected", { pair: null, message: "that chain is off" });
    expect(t.s.read()).to.include({ state: "paused" });
    expect(t.s.read().pairs[0].why).to.include("that chain is off");
    t.at(60000);
    expect(t.s.read()).to.include({ state: "quoting" });
    t.up = false;
    expect(t.s.read()).to.include({ state: "connecting" });
    t.s.note("maker_desk_refused", { message: "this maker is suspended" });
    expect(t.s.read()).to.include({ state: "refused", refusal: "this maker is suspended" });
  });

  it("follows a swap to its end, and links only to a real signature", () => {
    const t = setup();
    const swap = { pair: "USDC/IDRX", side: "bids", size: "1000000", counterAmount: "1790000" };
    t.s.note("maker_desk_signed", { fillId: "a", ...swap });
    t.s.note("maker_desk_signed", { fillId: "b", ...swap });
    t.s.note("maker_desk_outcome", { fillId: "a", status: "confirmed", txSignature: "5".repeat(88) });
    t.s.note("maker_desk_outcome", { fillId: "b", status: "reverted", txSignature: "javascript:alert(1)" });
    const [b, a] = t.s.read().swaps;
    expect(a).to.include({ state: "filled", tx: "5".repeat(88), side: "buy" });
    expect(b).to.include({ state: "failed", tx: null });
  });

  it("survives nonsense in a request, and keeps only the latest swaps", () => {
    const t = setup();
    for (const f of [undefined, {}, { pair: "__proto__", side: "x", size: {}, reason: "constructor" }, { pair: "USDC/IDRX", side: "asks", size: "9".repeat(5000) }]) {
      t.s.note("maker_desk_declined", f);
    }
    expect(t.s.read().swaps).to.have.length(4);
    expect(t.s.read().swaps.every((s) => typeof s.why === "string")).to.equal(true);
    for (let i = 0; i < KEEP_SWAPS * 2; i += 1) t.s.note("maker_desk_declined", { fillId: `f${i}` });
    expect(t.s.read().swaps).to.have.length(KEEP_SWAPS);
    expect(t.s.read().swaps[0].id).to.equal(`f${KEEP_SWAPS * 2 - 1}`);
  });
});
