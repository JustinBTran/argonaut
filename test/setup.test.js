// The setup page: what it may read, what it refuses to write, and the one thing it will not touch.
const { expect } = require("chai");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const setup = require("../src/setup");
const { startPage } = require("../src/page");
const { createKeyFile } = require("../src/keys");

const VALID = {
  feed: { type: "coinbase" },
  pairs: [{ chain: "solana", pair: "XSGD/USDC", sides: "both", size: "2", spreadBps: 30 }],
};

describe("setup", () => {
  let dir, file;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "argonaut-setup-"));
    file = path.join(dir, "argonaut.json");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  describe("what it reads", () => {
    it("offers a starting point when there are no settings yet", () => {
      const s = setup.state(file, { env: {} });
      expect(s.exists).to.equal(false);
      expect(s.ready).to.equal(false);
      expect(s.settings.pairs).to.have.length(1);
      expect(s.key.empty).to.equal(true);
    });

    it("says what is wrong rather than hiding it", () => {
      fs.writeFileSync(file, JSON.stringify({ pairs: [{ chain: "solana", pair: "XSGD/USDC", size: "2" }] }));
      const s = setup.state(file, { env: {} });
      expect(s.ready).to.equal(false);
      expect(s.problem).to.match(/needs a feed/);
    });

    it("hands back the text of a file that is not JSON, rather than offering to replace it", () => {
      fs.writeFileSync(file, "{ this is not json");
      const s = setup.state(file, { env: {} });
      expect(s.settings).to.equal(null);
      expect(s.text).to.contain("not json");
      expect(s.problem).to.match(/not valid JSON/);
    });

    it("names the tokens a pair may use, so the page cannot offer one the bot would refuse", () => {
      const s = setup.state(file, { env: {} });
      expect(Object.keys(s.tokens)).to.deep.equal(["solana"]);
      expect(s.tokens.solana.map((t) => t.symbol)).to.include.members(["XSGD", "USDC", "IDRX"]);
      expect(s.tokens.solana.find((t) => t.symbol === "IDRX").decimals).to.equal(2);
    });

    it("says whether a secret is set and never what it says", () => {
      const s = setup.state(file, { env: { HOYENA_MAKER_API_KEY: "sk_live_not_in_the_answer" } });
      const names = s.secrets.map((x) => x.name);
      expect(names).to.include("HOYENA_MAKER_API_KEY");
      expect(s.secrets.find((x) => x.name === "HOYENA_MAKER_API_KEY").set).to.equal(true);
      expect(s.secrets.find((x) => x.name === "PYTH_API_KEY").set).to.equal(false);
      expect(JSON.stringify(s)).to.not.contain("not_in_the_answer");
    });

    it("reports the signing address without putting the key in the answer", () => {
      const address = createKeyFile(path.join(dir, "argonaut-key.txt"));
      const s = setup.state(file, { env: {} });
      expect(s.key.address).to.equal(address);
      expect(s.key.empty).to.equal(false);
      expect(JSON.stringify(s)).to.not.contain(fs.readFileSync(path.join(dir, "argonaut-key.txt"), "utf8").trim());
    });
  });

  describe("what it writes", () => {
    it("saves settings the bot would accept", () => {
      const s = setup.save(file, VALID, { env: {} });
      expect(s.ready).to.equal(true);
      expect(JSON.parse(fs.readFileSync(file, "utf8")).pairs[0].pair).to.equal("XSGD/USDC");
      // And leaves somewhere for the key to go, as `init` does.
      expect(fs.existsSync(path.join(dir, "argonaut-key.txt"))).to.equal(true);
    });

    it("refuses what the bot would refuse, and writes nothing", () => {
      expect(() => setup.save(file, { feed: { type: "coinbase" }, pairs: [] }, { env: {} }))
        .to.throw(/at least one pair/);
      expect(() => setup.save(file, { ...VALID, nonsense: true }, { env: {} }))
        .to.throw(/unknown setting "nonsense"/);
      expect(() => setup.save(file, { ...VALID, pairs: [{ chain: "solana", pair: "XSGD/USDC", size: "0.0000001" }] }, { env: {} }))
        .to.throw(/decimals/);
      expect(fs.existsSync(file)).to.equal(false);
    });

    it("will not loosen the jump guard", () => {
      expect(() => setup.save(file, { ...VALID, maxJumpBps: 500 }, { env: {} })).to.throw(/at most 50/);
    });

    it("leaves a settings file in place when the write of a new one fails", () => {
      setup.save(file, VALID, { env: {} });
      const before = fs.readFileSync(file, "utf8");
      expect(() => setup.save(file, { ...VALID, pairs: [] }, { env: {} })).to.throw();
      expect(fs.readFileSync(file, "utf8")).to.equal(before);
    });
  });

  describe("the key", () => {
    it("makes a capped key when there is none", () => {
      setup.save(file, VALID, { env: {} });
      const { address, state } = setup.makeCappedKey(file, { env: {} });
      expect(address).to.match(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
      expect(state.key.address).to.equal(address);
    });

    it("refuses to overwrite a key that is already there", () => {
      setup.save(file, VALID, { env: {} });
      const address = createKeyFile(path.join(dir, "argonaut-key.txt"));
      expect(() => setup.makeCappedKey(file, { env: {} })).to.throw(/already has a key/);
      expect(setup.state(file, { env: {} }).key.address).to.equal(address);
    });
  });
});

describe("the setup page's server", () => {
  let page, port, key, dir, file, calls;

  const ask = (path_, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: path_, method, headers }, (res) => {
      let text = "";
      res.on("data", (d) => { text += d; });
      res.on("end", () => resolve({ code: res.statusCode, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "argonaut-page-"));
    file = path.join(dir, "argonaut.json");
    calls = [];
    page = await startPage({
      port: 0,
      setup: {
        state: () => setup.state(file, { env: {} }),
        save: (settings) => setup.save(file, settings, { env: {} }),
        makeCappedKey: () => setup.makeCappedKey(file, { env: {} }),
        check: () => { calls.push("check"); return { wallet: "W", signer: "S", results: [] }; },
        signup: () => { calls.push("signup"); return { chain: "solana" }; },
      },
    });
    const url = new URL(page.url);
    port = Number(url.port);
    key = url.hash.slice(1);
  });
  after(() => { page.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const auth = { authorization: () => ({ authorization: `Bearer ${key}` }) };

  it("serves the settings form at /", async () => {
    const res = await ask("/");
    expect(res.code).to.equal(200);
    expect(res.body).to.contain("Set up your desk");
    // And never asks for a key, which is the promise the README makes.
    expect(res.body.toLowerCase()).to.not.contain("private key</label>");
  });

  it("answers nothing without the key", async () => {
    for (const [p, method] of [["/settings", "GET"], ["/settings", "PUT"], ["/capped-key", "POST"], ["/check", "GET"], ["/signup", "GET"]]) {
      const res = await ask(p, { method });
      expect(res.code, `${method} ${p}`).to.equal(401);
    }
  });

  it("does not serve the running bot's routes", async () => {
    const res = await ask("/status", { headers: auth.authorization() });
    expect(res.code).to.equal(404);
  });

  it("reads and writes settings", async () => {
    const before = JSON.parse((await ask("/settings", { headers: auth.authorization() })).body);
    expect(before.exists).to.equal(false);

    const put = await ask("/settings", {
      method: "PUT",
      headers: { ...auth.authorization(), "content-type": "application/json" },
      body: JSON.stringify({ settings: VALID }),
    });
    expect(put.code).to.equal(200);
    expect(JSON.parse(put.body).ready).to.equal(true);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).feed.type).to.equal("coinbase");
  });

  it("gives the operator the reason when settings are refused", async () => {
    const res = await ask("/settings", {
      method: "PUT",
      headers: { ...auth.authorization(), "content-type": "application/json" },
      body: JSON.stringify({ settings: { ...VALID, pairs: [] } }),
    });
    expect(res.code).to.equal(400);
    expect(JSON.parse(res.body).error).to.match(/at least one pair/);
  });

  it("refuses a body that is not JSON", async () => {
    const res = await ask("/settings", {
      method: "PUT",
      headers: { ...auth.authorization(), "content-type": "application/json" },
      body: "not json at all",
    });
    expect(res.code).to.equal(400);
    expect(JSON.parse(res.body).error).to.match(/not JSON/);
  });

  it("refuses a body too large to be real", async () => {
    const res = await ask("/settings", {
      method: "PUT",
      headers: { ...auth.authorization(), "content-type": "application/json" },
      body: JSON.stringify({ settings: { note: "x".repeat(200 * 1024) } }),
    });
    expect(res.code).to.equal(400);
  });

  it("runs the same checks the terminal would", async () => {
    const res = await ask("/check", { headers: auth.authorization() });
    expect(res.code).to.equal(200);
    expect(JSON.parse(res.body).wallet).to.equal("W");
    expect(calls).to.include("check");
  });

  it("answers only to its own address", async () => {
    const res = await ask("/settings", { headers: { ...auth.authorization(), host: "evil.test" } });
    expect(res.code).to.equal(403);
  });
});
