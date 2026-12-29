// The bot's page: what it is doing, a button to stop it, and -- before it runs -- the form that
// writes its settings, for a browser on this computer.
//
// It is reachable by every program on this computer and, through the browser, by every website its
// owner visits. So it listens on this computer only, answers only to its own address (or a website
// could point a name of its own here and read it), and tells nothing to anyone without the key that
// is in the link the bot prints. The key is after the "#", which browsers do not send or pass on.
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");

const DEFAULT_PORT = 4400;
const HOST = "127.0.0.1";
const FOLDER = path.join(__dirname, "..", "page");
const FILES = {
  "/page.css": ["page.css", "text/css; charset=utf-8"],
  "/page.js": ["page.js", "text/javascript; charset=utf-8"],
  "/setup.js": ["setup.js", "text/javascript; charset=utf-8"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
};
// Which document "/" is: the bot's own page while it runs, the settings form before it does. In
// `desk` mode both are served -- the form at "/" and the monitor at "/monitor" -- because that mode
// is the whole life of a desk, and which one an operator wants depends on whether it is trading.
const SHELL = { run: ["index.html", "text/html; charset=utf-8"], setup: ["setup.html", "text/html; charset=utf-8"] };
const MONITOR = ["index.html", "text/html; charset=utf-8"];
// A settings file is a few hundred bytes. Anything beyond this is not a mistake anyone makes, and
// reading it would mean holding whatever a program on this computer decided to send.
const MAX_BODY_BYTES = 128 * 1024;
const HEADERS = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; "
    + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "cross-origin-resource-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

const digest = (text) => crypto.createHash("sha256").update(text).digest();

/** Read a request's body, as JSON, with a cap. Rejects rather than holding what it cannot use. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let text = "";
    let over = false;
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      if (over) return;
      text += chunk;
      if (text.length > MAX_BODY_BYTES) { over = true; reject(new Error("that was too large to read")); }
    });
    req.on("end", () => {
      if (over) return;
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(new Error("that was not JSON")); }
    });
    req.on("error", reject);
  });
}

/** Serve the page. Resolves to `{ url, close }`, on another port if the one asked for is taken.
 *
 *  Three modes, and exactly one of them per page:
 *
 *  - `status` and `halt`: a desk that is already running, which this page reports on and can stop.
 *    What `run` serves, and what a container or a server runs.
 *  - `setup`: the settings form alone, with no desk to report on.
 *  - `desk`: both, plus starting and stopping. The settings form at "/", the monitor at
 *    "/monitor", and settings that may only be written while nothing is trading -- because they
 *    are read when a desk starts, so writing them under a running one would show an operator
 *    settings their desk never saw. */
async function startPage({ status, halt, setup = null, desk = null, port = DEFAULT_PORT }) {
  const mode = desk ? "desk" : setup ? "setup" : "run";
  // In `desk` mode the form is what "/" is: a desk that is not running yet is the common case,
  // and the monitor is one link away at "/monitor".
  const [shellName, shellType] = SHELL[mode === "desk" ? "setup" : mode];
  const files = Object.fromEntries(Object.entries(FILES)
    .map(([url, [name, type]]) => [url, { type, body: fs.readFileSync(path.join(FOLDER, name)) }]));
  files["/"] = { type: shellType, body: fs.readFileSync(path.join(FOLDER, shellName)) };
  if (mode === "desk") {
    const [name, type] = MONITOR;
    files["/monitor"] = { type, body: fs.readFileSync(path.join(FOLDER, name)) };
  }
  const key = crypto.randomBytes(24).toString("base64url");
  const expected = digest(`Bearer ${key}`);
  let hosts = [];

  // What each mode answers. A route that takes a body says so, because only those are read: a
  // body sent to anything else is discarded unread rather than buffered.
  const settingsRoutes = setup ? {
    "GET /settings": () => {
      // Said by the page rather than discovered by a failed save: the form is drawn read-only
      // when a desk is running, and it can only do that if it is told.
      const state = setup.state();
      return { ...state, locked: !!(desk && desk.running()), canStart: !!desk };
    },
    "PUT /settings": (body) => {
      if (desk && desk.running()) throw new Error("stop the desk before changing its settings; it reads them when it starts");
      return setup.save(body.settings);
    },
    "POST /capped-key": () => {
      if (desk && desk.running()) throw new Error("stop the desk before changing the key it signs with");
      return setup.makeCappedKey();
    },
    "GET /check": () => setup.check(),
    "GET /signup": () => setup.signup(),
  } : {};
  const routes = desk ? {
    ...settingsRoutes,
    "GET /status": () => desk.status(),
    "POST /start": (body) => desk.start({ dryRun: !!body.dryRun }),
    // Lets go of the desk rather than only halting it, so settings can be changed and a new one
    // started. `released` is what tells the monitor to send the operator back to the form.
    "POST /stop": () => desk.stop(),
  } : setup ? settingsRoutes : {
    "GET /status": () => status(),
    "POST /stop": () => { halt(); return status(); },
  };
  const TAKES_BODY = new Set(["PUT /settings", "POST /start"]);

  async function answer(req, res) {
    const send = (code, body, type = "application/json") => {
      res.writeHead(code, { ...HEADERS, "content-type": type });
      res.end(type === "application/json" ? JSON.stringify(body) : body);
    };
    if (!hosts.includes(req.headers.host)) { req.resume(); return send(403, { error: "wrong_address" }); }
    const ask = `${req.method} ${req.url}`;
    if (req.method === "GET" && Object.hasOwn(files, req.url)) { req.resume(); return send(200, files[req.url].body, files[req.url].type); }
    if (!Object.hasOwn(routes, ask)) { req.resume(); return send(404, { error: "not_found" }); }
    if (!crypto.timingSafeEqual(digest(req.headers.authorization || ""), expected)) {
      req.resume();
      return send(401, { error: "wrong_key" });
    }
    let body = {};
    if (TAKES_BODY.has(ask)) {
      try { body = await readBody(req); } catch (e) { return send(400, { error: e.message }); }
    } else {
      req.resume();
    }
    try {
      return send(200, await routes[ask](body));
    } catch (e) {
      // What an operator typed being wrong is an ordinary answer, not a fault in the page: it is
      // the message they need to read, so it is given to them rather than logged here.
      return send(400, { error: e.message });
    }
  }

  const server = http.createServer((req, res) => {
    answer(req, res).catch((e) => {
      console.error(`The page could not answer: ${e.message}`);
      if (!res.headersSent) res.writeHead(500, HEADERS);
      res.end();
    });
  });
  const listen = (on) => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(on, HOST, () => { server.off("error", reject); resolve(); });
  });
  try { await listen(port); } catch (e) {
    if (e.code !== "EADDRINUSE" && e.code !== "EACCES") throw e;
    await listen(0);
  }
  server.on("error", (e) => console.error(`The page had a problem: ${e.message}`));
  const at = server.address().port;
  hosts = [`${HOST}:${at}`, `localhost:${at}`];
  return {
    url: `http://${HOST}:${at}/#${key}`,
    close() { server.close(); server.closeAllConnections(); },
  };
}

module.exports = { startPage, DEFAULT_PORT };
