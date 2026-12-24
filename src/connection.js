// The desk's end of the socket: dial, prove who we are, stay connected, come back when dropped.
//
// "Connected" here means the venue accepted the session, not that a socket is open. Anything sent
// before the challenge is answered makes the venue hang up, so a desk that quoted on an open socket
// would sometimes knock itself off while connecting.
"use strict";

const WebSocketDefault = require("ws");

// The venue pings every 15 seconds. Three missed and the line is dead, even if the socket does not
// know it yet: a dropped network can leave one looking open for many minutes.
const SILENCE_MS = 45000;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30000;

function createConnection({
  url, apiKey, signingKey, log = () => {}, WebSocket = WebSocketDefault,
  silenceMs = SILENCE_MS, retryMinMs = RETRY_MIN_MS, retryMaxMs = RETRY_MAX_MS,
}) {
  let ws = null;
  let accepted = false;
  let stopped = true;
  let retryMs = retryMinMs;
  let retryTimer = null;
  let silenceTimer = null;
  let onMessage = () => {};
  let onSession = () => {};

  const write = (socket, msg) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
  };

  function heard(socket) {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
      log("maker_desk_venue_silent", { afterMs: silenceMs });
      socket.terminate();
    }, silenceMs);
  }

  function receive(socket, raw) {
    heard(socket);
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return log("maker_desk_bad_message_from_venue", {});
    }
    switch (msg && msg.type) {
      case "challenge": {
        // Proves this process holds the signing key and not merely the API key.
        let signature;
        try { signature = signingKey.signChallenge(msg.challenge); } catch (e) {
          log("maker_desk_challenge_refused", { err: e.message });
          return socket.terminate();
        }
        return write(socket, { type: "authenticate", challenge: msg.challenge, signature });
      }
      case "sessionAccepted":
        accepted = true;
        retryMs = retryMinMs;
        log("maker_desk_connected", { makerId: msg.makerId, pairs: msg.pairs });
        return onSession(msg);
      case "ping":
        return write(socket, { type: "pong" });
      case "error":
        return log("maker_desk_refused", { code: msg.code, message: msg.message });
      case "bookRejected":
        return log("maker_desk_book_rejected", { pair: msg.pair, code: msg.code, message: msg.message });
      default:
        return onMessage(msg);
    }
  }

  function connect() {
    const socket = new WebSocket(url, {
      headers: { authorization: `Bearer ${apiKey}` }, handshakeTimeout: 10000,
    });
    ws = socket;
    heard(socket);
    socket.on("message", (raw) => receive(socket, raw));
    socket.on("error", (e) => log("maker_desk_socket_error", { err: e.message }));
    socket.on("close", () => {
      clearTimeout(silenceTimer);
      accepted = false;
      if (stopped) return;
      log("maker_desk_disconnected", { retryInMs: retryMs });
      retryTimer = setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, retryMaxMs);
    });
  }

  return {
    send: (msg) => { if (accepted) write(ws, msg); },
    connected: () => accepted && ws.readyState === WebSocket.OPEN,
    onMessage: (fn) => { onMessage = fn; },
    onSession: (fn) => { onSession = fn; },
    start() {
      if (!stopped) return;
      stopped = false;
      connect();
    },
    stop() {
      stopped = true;
      accepted = false;
      clearTimeout(retryTimer);
      clearTimeout(silenceTimer);
      if (ws) ws.close();
    },
  };
}

module.exports = { createConnection, SILENCE_MS };
