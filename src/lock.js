// Which process is running a desk from these settings, so a second one cannot start quietly.
//
// Two desks on one key is the mistake this exists to stop: they overwrite each other's prices,
// and the venue does not close the older socket when the newer one arrives, so the stale session's
// cleanup takes the live one's books with it. That used to need somebody running the command
// twice; with a page that has a "go live" button it needs one click, so it is worth a file.
//
// The file is beside the settings, because that is what a desk is: one settings file, one key, one
// desk. What it cannot catch is the same key run from another folder, or from another machine --
// the first wants a lock kept under the key's own address, the second cannot be done from here at
// all and is the venue's to enforce. Said plainly in the README rather than implied by a file.
//
// Nothing here trusts the file to be current. A desk killed outright leaves one behind, so a lock
// naming a process that is gone is stale and taken over rather than obeyed: a stale lock that
// stopped an operator restarting their own desk would be worse than no lock.
"use strict";

const fs = require("fs");
const path = require("path");

const NAME = ".argonaut.lock";

const fileFor = (settingsFile) => path.join(path.dirname(settingsFile), NAME);

/** Whether a process is still there. Not whether it is ours: a pid can be reused, which is why
 *  what is written beside it is reported rather than relied on. */
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    // Signal 0 asks the question without sending anything.
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists and belongs to somebody else, which still means the pid is taken.
    return e.code === "EPERM";
  }
}

/** What the lock says, or null when there is none and `stale` when the process it names is gone. */
function read(settingsFile) {
  let text;
  try {
    text = fs.readFileSync(fileFor(settingsFile), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  let held;
  try {
    held = JSON.parse(text);
  } catch {
    // Unreadable means somebody wrote something else here, or a write was cut short. Treated as
    // stale rather than as a reason to refuse: it names nothing that can be checked.
    return { pid: null, stale: true, unreadable: true };
  }
  return { ...held, stale: !alive(held.pid) };
}

/** Take the lock, or throw saying who has it.
 *
 *  `O_EXCL` is what makes this a lock rather than a note: two processes starting at the same moment
 *  cannot both create the file, so one of them loses and reads the other's. */
function take(settingsFile, what = {}) {
  const file = fileFor(settingsFile);
  const held = read(settingsFile);
  if (held && !held.stale) {
    const since = held.startedAt ? `, running since ${held.startedAt}` : "";
    const where = held.page ? `\nIts page: ${held.page}` : "";
    throw new Error(`a desk is already running from these settings (process ${held.pid}${since}).`
      + ` Stop it before starting another: two on one key overwrite each other's prices.${where}`);
  }
  if (held) fs.rmSync(file, { force: true });
  const body = `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), ...what }, null, 2)}\n`;
  try {
    fs.writeFileSync(file, body, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    // Somebody won the race between the read above and this write.
    const now = read(settingsFile);
    throw new Error(`a desk started from these settings a moment ago (process ${now && now.pid}). Only one can run at a time.`);
  }
  let released = false;
  return {
    file,
    /** Give it up. Safe to call twice, and it never removes a lock somebody else now holds. */
    release() {
      if (released) return;
      released = true;
      const now = read(settingsFile);
      if (now && now.pid === process.pid) fs.rmSync(file, { force: true });
    },
    /** Add to what the lock says, such as the page's address once it is known. */
    describe(more) {
      const now = read(settingsFile);
      if (!now || now.pid !== process.pid) return;
      const { stale, ...rest } = now;
      fs.writeFileSync(file, `${JSON.stringify({ ...rest, ...more }, null, 2)}\n`, { mode: 0o600 });
    },
  };
}

module.exports = { take, read, alive, NAME, fileFor };
