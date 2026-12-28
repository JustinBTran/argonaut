// The bot's page: what it is doing, and a button to stop it, for a browser on this computer.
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
  "/": ["index.html", "text/html; charset=utf-8"],
  "/page.css": ["page.css", "text/css; charset=utf-8"],
  "/page.js": ["page.js", "text/javascript; charset=utf-8"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
};
const HEADERS = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; "
    + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "cross-origin-resource-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

const digest = (text) => crypto.createHash("sha256").update(text).digest();

/** Serve the page. Resolves to `{ url, close }`, on another port if the one asked for is taken. */
async function startPage({ status, halt, port = DEFAULT_PORT }) {
  const files = Object.fromEntries(Object.entries(FILES)
    .map(([url, [name, type]]) => [url, { type, body: fs.readFileSync(path.join(FOLDER, name)) }]));
  const key = crypto.randomBytes(24).toString("base64url");
  const expected = digest(`Bearer ${key}`);
  let hosts = [];

  function answer(req, res) {
    const send = (code, body, type = "application/json") => {
      res.writeHead(code, { ...HEADERS, "content-type": type });
      res.end(type === "application/json" ? JSON.stringify(body) : body);
    };
    if (!hosts.includes(req.headers.host)) return send(403, { error: "wrong_address" });
    const ask = `${req.method} ${req.url}`;
    if (req.method === "GET" && Object.hasOwn(files, req.url)) return send(200, files[req.url].body, files[req.url].type);
    if (ask !== "GET /status" && ask !== "POST /stop") return send(404, { error: "not_found" });
    if (!crypto.timingSafeEqual(digest(req.headers.authorization || ""), expected)) return send(401, { error: "wrong_key" });
    if (ask === "POST /stop") halt();
    return send(200, status());
  }

  const server = http.createServer((req, res) => {
    req.resume();
    try { answer(req, res); } catch (e) {
      console.error(`The page could not answer: ${e.message}`);
      if (!res.headersSent) res.writeHead(500, HEADERS);
      res.end();
    }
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
