// One desk per settings file, and what happens to a lock left behind by a desk that was killed.
const { expect } = require("chai");
const fs = require("fs");
const os = require("os");
const path = require("path");
const lock = require("../src/lock");

describe("the desk lock", () => {
  let dir, file;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "argonaut-lock-"));
    file = path.join(dir, "argonaut.json");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("says nothing is running when there is no lock", () => {
    expect(lock.read(file)).to.equal(null);
  });

  it("records who holds it", () => {
    const held = lock.take(file, { dryRun: true, signer: "ABC" });
    const now = lock.read(file);
    expect(now.pid).to.equal(process.pid);
    expect(now.dryRun).to.equal(true);
    expect(now.signer).to.equal("ABC");
    expect(now.stale).to.equal(false);
    expect(now.startedAt).to.be.a("string");
    held.release();
  });

  it("refuses a second desk, and says where the first one's page is", () => {
    const held = lock.take(file, {});
    held.describe({ page: "http://127.0.0.1:4400/#abc" });
    expect(() => lock.take(file, {})).to.throw(/already running .*process \d+/);
    expect(() => lock.take(file, {})).to.throw(/127\.0\.0\.1:4400/);
    held.release();
    // And once it is given up, the next desk may have it.
    const next = lock.take(file, {});
    expect(lock.read(file).pid).to.equal(process.pid);
    next.release();
  });

  it("takes over a lock left by a process that is gone", () => {
    // A pid that cannot be running: the kernel would have to have allocated it, and 0 is never a
    // process id a desk could have.
    fs.writeFileSync(lock.fileFor(file), JSON.stringify({ pid: 2147483646, startedAt: "2026-01-01T00:00:00.000Z" }));
    const before = lock.read(file);
    expect(before.stale).to.equal(true);
    const held = lock.take(file, {});
    expect(lock.read(file).pid).to.equal(process.pid);
    held.release();
  });

  it("treats a lock it cannot read as stale rather than as a reason to refuse", () => {
    fs.writeFileSync(lock.fileFor(file), "not json");
    expect(lock.read(file).stale).to.equal(true);
    const held = lock.take(file, {});
    expect(lock.read(file).pid).to.equal(process.pid);
    held.release();
  });

  it("releasing twice is harmless, and never removes somebody else's lock", () => {
    const held = lock.take(file, {});
    held.release();
    // Another process takes it; the first one's second release must not delete it.
    fs.writeFileSync(lock.fileFor(file), JSON.stringify({ pid: process.pid + 100000, startedAt: new Date().toISOString() }));
    held.release();
    expect(fs.existsSync(lock.fileFor(file))).to.equal(true);
  });

  it("knows a live process from a dead one", () => {
    expect(lock.alive(process.pid)).to.equal(true);
    expect(lock.alive(2147483646)).to.equal(false);
    expect(lock.alive(0)).to.equal(false);
    expect(lock.alive(null)).to.equal(false);
  });
});
