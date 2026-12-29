// Starting, watching and stopping a desk from the page, and what that page refuses while it runs.
const { expect } = require("chai");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const setup = require("../src/setup");
const { createConsole, IDLE } = require("../src/console");
const { startPage } = require("../src/page");
const { createKeyFile } = require("../src/keys");

const VALID = {
  feed: { type: "coinbase" },
  pairs: [{ chain: "solana", pair: "XSGD/USDC", sides: "both", size: "2", spreadBps: 30 }],
};

/** A desk that starts without a venue, a feed or a chain to read. */
const fakeRun = (log = []) => async (config, { dryRun }) => {
  log.push({ started: true, dryRun, pairs: config.pairs.map((p) => p.pair) });
  let stopped = false;
  return {
    status: () => ({ ...IDLE, state: stopped ? "stopped" : "quoting", dryRun, startedAt: 1, pairs: [] }),
    halt() { stopped = true; },
    stop() { stopped = true; log.push({ stopped: true }); },
  };
};

describe("the desk console", () => {
  let dir, file, log, desk;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "argonaut-console-"));
    file = path.join(dir, "argonaut.json");
    log = [];
    desk = createConsole(file, { start: fakeRun(log), env: {} });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("reports an idle desk in the shape the monitor already knows", () => {
    const s = desk.status();
    expect(s.running).to.equal(false);
    expect(s.state).to.equal("stopped");
    expect(s.pairs).to.deep.equal([]);
    expect(s.swaps).to.deep.equal([]);
    // So the monitor does not tell somebody holding this page to press Ctrl-C.
    expect(s.managed).to.equal(true);
  });

  it("says a running dry run is managed, so the monitor keeps a way out of it", async () => {
    setup.save(file, VALID, { env: {} });
    await desk.start({ dryRun: true });
    const s = desk.status();
    // The monitor hides "stop" on a dry run, because `run --dry-run` has nothing to stop. One
    // started from the page does: that button is the only way back to the settings, so the
    // monitor needs both of these to tell the two apart.
    expect(s.dryRun).to.equal(true);
    expect(s.managed).to.equal(true);
    desk.stop();
  });

  it("will not start without settings the bot would accept", async () => {
    let threw = null;
    try { await desk.start({ dryRun: true }); } catch (e) { threw = e; }
    expect(threw, "starting with no settings file must be refused").to.not.equal(null);
    expect(desk.running()).to.equal(false);
  });

  it("starts a dry run with no key at all", async () => {
    setup.save(file, VALID, { env: {} });
    const out = await desk.start({ dryRun: true });
    expect(out).to.deep.equal({ running: true, dryRun: true });
    expect(desk.running()).to.equal(true);
    expect(log[0]).to.deep.include({ started: true, dryRun: true });
    expect(desk.status().state).to.equal("quoting");
  });

  it("needs a key to go live", async () => {
    setup.save(file, VALID, { env: {} });
    let threw = null;
    try { await desk.start({ dryRun: false }); } catch (e) { threw = e; }
    expect(threw, "a live start with an empty key file must be refused").to.not.equal(null);
    expect(desk.running()).to.equal(false);
  });

  it("goes live once there is a key", async () => {
    setup.save(file, VALID, { env: {} });
    createKeyFile(path.join(dir, "argonaut-key.txt"));
    const out = await desk.start({ dryRun: false });
    expect(out.dryRun).to.equal(false);
    expect(desk.running()).to.equal(true);
  });

  it("refuses a second desk rather than leaving one unreachable", async () => {
    setup.save(file, VALID, { env: {} });
    await desk.start({ dryRun: true });
    let threw = null;
    try { await desk.start({ dryRun: true }); } catch (e) { threw = e; }
    expect(threw && threw.message).to.match(/already running/);
    expect(log.filter((l) => l.started)).to.have.length(1);
  });

  it("lets go on stop, so the settings can change and a new desk can start", async () => {
    setup.save(file, VALID, { env: {} });
    await desk.start({ dryRun: true });
    expect(desk.stop()).to.deep.equal({ running: false, released: true });
    expect(desk.running()).to.equal(false);
    expect(log.some((l) => l.stopped)).to.equal(true);
    // And again, which is the whole point of letting go.
    await desk.start({ dryRun: true });
    expect(desk.running()).to.equal(true);
  });

  it("stops without complaint when there is nothing to stop", () => {
    expect(desk.stop()).to.deep.equal({ running: false, released: true });
  });
});

describe("the desk page", () => {
  let page, port, key, dir, file, desk;

  const ask = (path_, { method = "GET", body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: path_, method, headers: { authorization: `Bearer ${key}`, ...headers } }, (res) => {
      let text = "";
      res.on("data", (d) => { text += d; });
      res.on("end", () => resolve({ code: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "argonaut-deskpage-"));
    file = path.join(dir, "argonaut.json");
    setup.save(file, VALID, { env: {} });
    desk = createConsole(file, { start: fakeRun(), env: {} });
    page = await startPage({
      port: 0,
      desk,
      setup: {
        state: () => setup.state(file, { env: {} }),
        save: (settings) => setup.save(file, settings, { env: {} }),
        makeCappedKey: () => setup.makeCappedKey(file, { env: {} }),
        check: () => ({ wallet: "W", signer: "S", results: [] }),
        signup: () => ({ chain: "solana" }),
      },
    });
    const url = new URL(page.url);
    port = Number(url.port);
    key = url.hash.slice(1);
  });
  afterEach(() => { desk.stop(); page.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  it("serves the form at / and the monitor at /monitor", async () => {
    const form = await new Promise((resolve) => http.get({ host: "127.0.0.1", port, path: "/" }, (res) => {
      let t = ""; res.on("data", (d) => { t += d; }); res.on("end", () => resolve(t));
    }));
    const monitor = await new Promise((resolve) => http.get({ host: "127.0.0.1", port, path: "/monitor" }, (res) => {
      let t = ""; res.on("data", (d) => { t += d; }); res.on("end", () => resolve(t));
    }));
    expect(form).to.contain("Set up your desk");
    expect(monitor).to.contain("page.js");
  });

  it("tells the form it may start a desk, and whether one is running", async () => {
    const before = await ask("/settings");
    expect(before.body.canStart).to.equal(true);
    expect(before.body.locked).to.equal(false);

    await ask("/start", { method: "POST", body: { dryRun: true } });
    const during = await ask("/settings");
    expect(during.body.locked).to.equal(true);
  });

  it("refuses to change settings or the key under a running desk", async () => {
    await ask("/start", { method: "POST", body: { dryRun: true } });
    const put = await ask("/settings", { method: "PUT", body: { settings: VALID } });
    expect(put.code).to.equal(400);
    expect(put.body.error).to.match(/stop the desk/);
    const k = await ask("/capped-key", { method: "POST" });
    expect(k.code).to.equal(400);
    expect(k.body.error).to.match(/stop the desk/);
  });

  it("starts, reports and releases through the page", async () => {
    expect((await ask("/status")).body.running).to.equal(false);
    const start = await ask("/start", { method: "POST", body: { dryRun: true } });
    expect(start.code).to.equal(200);
    expect((await ask("/status")).body.state).to.equal("quoting");
    const stop = await ask("/stop", { method: "POST" });
    expect(stop.body.released).to.equal(true);
    expect((await ask("/status")).body.running).to.equal(false);
  });

  it("still answers nothing without the key", async () => {
    const res = await ask("/start", { method: "POST", body: { dryRun: true }, headers: { authorization: "Bearer wrong" } });
    expect(res.code).to.equal(401);
    expect(desk.running()).to.equal(false);
  });
});

describe("a desk running in another process", () => {
  const lock = require("../src/lock");
  let dir, file, desk;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "argonaut-elsewhere-"));
    file = path.join(dir, "argonaut.json");
    setup.save(file, VALID, { env: {} });
    desk = createConsole(file, { start: fakeRun(), env: {} });
  });
  afterEach(() => { desk.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  it("is reported, with the page that is watching it", () => {
    fs.writeFileSync(lock.fileFor(file), JSON.stringify({
      pid: process.pid, startedAt: "2026-12-28T07:00:00.000Z", page: "http://127.0.0.1:4400/#abc", dryRun: false,
    }));
    const held = desk.elsewhere();
    expect(held.pid).to.equal(process.pid);
    expect(held.page).to.equal("http://127.0.0.1:4400/#abc");
  });

  it("is not reported when the process that held it is gone", () => {
    fs.writeFileSync(lock.fileFor(file), JSON.stringify({ pid: 2147483646, startedAt: "2026-12-28T07:00:00.000Z" }));
    expect(desk.elsewhere()).to.equal(null);
  });

  it("stops this process starting one of its own", async () => {
    fs.writeFileSync(lock.fileFor(file), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    let threw = null;
    try { await desk.start({ dryRun: true }); } catch (e) { threw = e; }
    expect(threw && threw.message).to.match(/already running/);
    expect(desk.running()).to.equal(false);
  });

  it("is not reported once this process holds the desk itself", async () => {
    await desk.start({ dryRun: true });
    expect(desk.elsewhere()).to.equal(null);
    expect(lock.read(file).pid).to.equal(process.pid);
    desk.stop();
    // And the lock goes with it.
    expect(lock.read(file)).to.equal(null);
  });
});
