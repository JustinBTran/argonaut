// The key the bot signs with: reading one, making one, and the two things it signs.
//
// Usually it is the private key of a wallet the maker keeps only for trading. Nothing here may put
// any of it in an error or a log.
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const w3 = require("@solana/web3.js");

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58, for the one message the venue wants it in. See `signChallenge` for which and why. */
function b58encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) { out = B58_ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  // Leading zero bytes carry no value to divide out, and each is a "1".
  for (const b of bytes) { if (b !== 0) break; out = "1" + out; }
  return out;
}

/** The bytes base58 text stands for, or null if it is not base58. */
function b58decode(text) {
  let n = 0n;
  for (const c of text) {
    const digit = B58_ALPHABET.indexOf(c);
    if (digit < 0) return null;
    n = n * 58n + BigInt(digit);
  }
  const bytes = [];
  while (n > 0n) { bytes.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of text) { if (c !== "1") break; bytes.unshift(0); }
  return bytes;
}

const publicHalf = (seed) => {
  const key = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
  return crypto.createPublicKey(key).export({ format: "der", type: "spki" }).subarray(12);
};

/** The 64-byte secret in a file, as wallets export it (base58) or as Solana's tools write it (a list
 *  of numbers). Errors name the file and never what is in it. */
function readSecret(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8").trim(); } catch (e) {
    throw new Error(e.code === "ENOENT" ? `${file} does not exist; run "node cli.js init" first` : `${file} could not be read: ${e.code}`);
  }
  if (!text) throw new Error(`${file} is empty. Paste your trading wallet's private key into it`);
  if (/^[a-z]+(\s+[a-z]+){11,}$/i.test(text)) {
    throw new Error(`${file} looks like a recovery phrase. Remove it, and paste the wallet's private key instead`);
  }
  let bytes = null;
  if (text.startsWith("[")) {
    try { bytes = JSON.parse(text); } catch { /* reported below */ }
    if (!Array.isArray(bytes) || !bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) bytes = null;
  } else if (text.length <= 100) bytes = b58decode(text);
  if (!bytes || bytes.length !== 64) throw new Error(`${file} should hold a wallet's private key: the text it exports, or a 64-byte Solana key file`);
  const secret = Buffer.from(bytes);
  // The second half is the address. One that does not belong to the first half is a damaged key.
  if (!publicHalf(secret.subarray(0, 32)).equals(secret.subarray(32))) throw new Error(`${file} holds a damaged private key. Export it again`);
  return secret;
}

function loadSigningKey(file) {
  const secret = readSecret(file);
  const address = b58encode(secret.subarray(32));
  // Read once and kept here. The alternative, reading the file again at each use, puts the key
  // on disk-to-memory paths repeatedly for no benefit.
  const der = { key: Buffer.concat([PKCS8_ED25519_PREFIX, secret.subarray(0, 32)]), format: "der", type: "pkcs8" };
  const signBytes = (bytes) => Buffer.from(crypto.sign(null, bytes, der)).toString("base64");
  return {
    address,
    // Signs the message, not the whole transaction: this desk never assembles one, and signing
    // only what it was asked to check is the point.
    sign: async (tx) => {
      const parsed = typeof tx === "string"
        ? w3.VersionedTransaction.deserialize(Buffer.from(tx, "base64"))
        : tx;
      return signBytes(parsed.message.serialize());
    },
    // The venue's handshake: proves this process holds the key, not merely the API key.
    //
    // BASE58 here, base64 for a fill signature above. Deliberate, documented that way on both
    // messages, and not interchangeable: a fill signature travels beside a base64 transaction and
    // is spliced into those bytes, while a challenge answer travels alone, where Solana's own
    // convention for a signature is all there is to go on.
    //
    // Only ever a short piece of text. This key can move money, and the smallest Solana transaction
    // is longer than this, so a "challenge" can never be one in disguise.
    signChallenge: (challenge) => {
      if (typeof challenge !== "string" || !/^[\x21-\x7e]{1,64}$/.test(challenge)) throw new Error("that is not a challenge this bot will sign");
      return b58encode(crypto.sign(null, Buffer.from(challenge, "utf8"), der));
    },
  };
}

/** An empty file, readable only by this user, for the maker to paste a private key into. */
function createEmptyKeyFile(file) {
  try { fs.writeFileSync(file, "", { mode: 0o600, flag: "wx" }); } catch (e) { if (e.code !== "EEXIST") throw e; }
}

/** Make a key and write it where only this user can read it. Returns its address. */
function createKeyFile(file) {
  createEmptyKeyFile(file);
  // Overwriting a key could lose a wallet, or leave every approval made to a key nobody holds.
  if (fs.readFileSync(file, "utf8").trim()) throw new Error(`${file} already holds a key; refusing to overwrite it`);
  const seed = crypto.randomBytes(32);
  const pub = publicHalf(seed);
  fs.writeFileSync(file, `${b58encode(Buffer.concat([seed, pub]))}\n`);
  return b58encode(pub);
}

module.exports = { loadSigningKey, createKeyFile, createEmptyKeyFile, b58encode };
