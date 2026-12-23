// Hoyena's end of the connection, as PROTOCOL.md describes it, for the bot to be tested against.
"use strict";

const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** The bytes a base58 string holds, or null if it is not base58. */
function b58decode(text) {
  let n = 0n;
  for (const ch of String(text)) {
    const i = B58.indexOf(ch);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  const out = [];
  while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; }
  for (const ch of String(text)) { if (ch !== "1") break; out.unshift(0); }
  return Buffer.from(out);
}

/** Whether `signature` (bytes) over `message` (bytes) was made by the key at this address. */
function signedBy(address, message, signature) {
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), b58decode(address)]);
  return crypto.verify(null, message, { key: spki, format: "der", type: "spki" }, signature);
}

/** A challenge answer: base58, over the challenge's own text. */
function verifySignature(address, challenge, signature) {
  const bytes = b58decode(signature);
  return !!bytes && bytes.length === 64 && signedBy(address, Buffer.from(challenge, "utf8"), bytes);
}

/** Listens on a free port. Holds what the maker says, and hangs up on whatever Hoyena would. */
async function startVenue({ address, apiKey }) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => wss.on("listening", resolve));
  const books = new Map();
  const paused = new Set();
  const answers = new Map();
  let session = null;

  wss.on("connection", (ws, req) => {
    const say = (msg) => ws.send(JSON.stringify(msg));
    if (req.headers.authorization !== `Bearer ${apiKey}`) return ws.close(1008, "unknown_maker_key");
    const challenge = crypto.randomBytes(32).toString("base64");
    let accepted = false;
    ws.on("close", () => { if (session === ws) { session = null; books.clear(); paused.clear(); } });
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw);
      if (!accepted) {
        // Anything but the answer to the challenge, a price included, ends the connection.
        if (msg.type !== "authenticate" || !verifySignature(address, challenge, msg.signature)) return ws.close(1008, "refused");
        accepted = true;
        session = ws;
        return say({ type: "sessionAccepted", makerId: "m1", chain: "solana", pairs: [] });
      }
      if (["book", "pause", "resume"].includes(msg.type) && msg.chain !== "solana") return say({ type: "error", code: "chain_not_enabled" });
      if (msg.type === "book") {
        const pair = `${msg.base}/${msg.quote}`;
        if (books.has(pair) && msg.seq <= books.get(pair).seq) return say({ type: "bookRejected", pair, code: "stale_seq" });
        books.set(pair, msg);
        return say({ type: "bookAccepted", chain: "solana", pair, seq: msg.seq });
      }
      if (msg.type === "pause") msg.pairs.forEach((p) => paused.add(p));
      if (msg.type === "resume") msg.pairs.forEach((p) => paused.delete(p));
      if (msg.type === "signature" || msg.type === "decline") answers.get(msg.fillId)?.(msg);
      return undefined;
    });
    return say({ type: "challenge", challenge, makerId: "m1", expiresInMs: 10000 });
  });

  return {
    url: `ws://127.0.0.1:${wss.address().port}`,
    /** The book being offered for a pair. A paused one is kept, and not offered. */
    offered: (pair) => (paused.has(pair) ? null : books.get(pair) || null),
    isPaused: (pair) => paused.has(pair),
    ask: (request) => new Promise((resolve) => {
      answers.set(request.fillId, resolve);
      session.send(JSON.stringify({ type: "signRequest", chain: "solana", deadlineMs: 10000, ...request }));
    }),
    stop() {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}

module.exports = { startVenue, verifySignature, signedBy };
