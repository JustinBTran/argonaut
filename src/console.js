// Starting and stopping the desk while a page watches, so an operator can go from empty settings
// to live prices without leaving the browser -- and back, to change something, without leaving a
// process running that is reading settings nobody can see any more.
//
// One desk at a time. `run` builds its own feeds, socket, desk and timers on every call and
// `stop` clears all of them, so starting again after a stop is a fresh set rather than a revival;
// what this holds is which one is current, and nothing else.
//
// Settings are read when the desk starts, which is why starting is the right moment to read them
// and why the page refuses to save while one is running: the alternative is a page showing
// settings the running desk never saw.
"use strict";

const { loadConfig } = require("./config");
const { loadSigningKey } = require("./keys");
const { withAccounts } = require("./chain");
const lockFile = require("./lock");

// What the monitor is shown when there is no desk. The same fields a running one has, so the page
// renders "stopped" from the shape it already knows rather than from a special case.
const IDLE = {
  state: "stopped", refusal: null, dryRun: false, startedAt: null,
  wallet: null, pairs: [], balances: null, swaps: [],
};

/** @param start  injectable for the tests, which have no venue to connect to. */
function createConsole(file, { start: startDesk = null, env = process.env } = {}) {
  const run = startDesk || ((...args) => require("./run").run(...args));
  let desk = null;
  let starting = false;
  let lock = null;

  /** Read the settings and the key the way `run` would, so a refusal here reads the same. */
  async function ready(dryRun) {
    const config = loadConfig(file, { env });
    if (dryRun) return { config, signingKey: null };
    const signingKey = loadSigningKey(config.keyFile);
    return { config: await withAccounts(config, signingKey.address), signingKey };
  }

  return {
    running: () => !!desk,
    /** A desk running from these settings in ANOTHER process, which this one cannot report on --
     *  only point at. Null when this process holds it, or when nobody does. */
    elsewhere() {
      if (desk) return null;
      const held = lockFile.read(file);
      return held && !held.stale ? { pid: held.pid, startedAt: held.startedAt || null, page: held.page || null, dryRun: !!held.dryRun } : null;
    },
    /** The desk's own status, or the idle shape when there is none.
     *
     *  `managed` is how the monitor knows it is not looking at a desk started from a terminal: a
     *  stopped desk here can be started again from the settings page, and saying "press Ctrl-C and
     *  run it again" to somebody holding that page would be wrong. */
    status: () => (desk
      ? { ...desk.status(), running: true, managed: true }
      : { ...IDLE, running: false, managed: true }),

    async start({ dryRun = false } = {}) {
      // Two starts at once would build two desks and leave one of them unreachable, quoting with
      // nothing able to stop it. The flag is set before the first await for that reason.
      if (desk || starting) throw new Error("the desk is already running; stop it before starting it again");
      starting = true;
      try {
        const { config, signingKey } = await ready(dryRun);
        // Taken before the desk exists, so a second process cannot get as far as connecting.
        lock = lockFile.take(file, { dryRun, signer: signingKey ? signingKey.address : null });
        try {
          desk = await run(config, { signingKey, dryRun });
        } catch (e) {
          lock.release();
          lock = null;
          throw e;
        }
        return { running: true, dryRun };
      } catch (e) {
        desk = null;
        throw e;
      } finally {
        starting = false;
      }
    },

    /** Stop trading and let go, so the settings can be changed and the desk started again. */
    stop() {
      if (!desk) return { running: false, released: true };
      desk.stop();
      desk = null;
      if (lock) { lock.release(); lock = null; }
      return { running: false, released: true };
    },

    /** Say where this desk's page is, so another process that finds the lock can point at it. */
    describe(more) { if (lock) lock.describe(more); },
  };
}

module.exports = { createConsole, IDLE };
