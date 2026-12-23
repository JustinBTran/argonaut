// The signing key: making one, reading one, and the two things it signs.
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const w3 = require("@solana/web3.js");

/** The capped delegate. Read from a file rather than an environment variable, because an env var
 *  is in the process listing of anything that can read /proc and in every crash report. */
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

function loadSigningKey(path) {
  const raw = JSON.parse(fs.readFileSync(path, "utf8"));
  const secret = Uint8Array.from(raw);
  if (secret.length !== 64) throw new Error(`${path} should hold a 64-byte secret key`);
  // The address is derived from the bytes rather than via `Keypair`, which is a stub in the
  // major version of web3.js this bot uses. An Ed25519 secret
  // key is the 32-byte seed followed by the 32-byte public key, so the address is already here.
  const address = new w3.PublicKey(secret.slice(32)).toBase58();
  // Read once and kept here. The alternative, reading the file again at each use, puts the key
  // on disk-to-memory paths repeatedly for no benefit.
  const der = { key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(secret.slice(0, 32))]), format: "der", type: "pkcs8" };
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
    signChallenge: (challenge) =>
      b58encode(crypto.sign(null, Buffer.from(challenge, "utf8"), der)),
  };
}

/** Make a key and write it where only this user can read it. Returns its address. */
function createKeyFile(file) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(16);
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  try {
    // "wx" refuses an existing file. Overwriting a signing key means every cap approved to the old
    // one is approved to a key nobody holds.
    fs.writeFileSync(file, JSON.stringify([...Buffer.concat([seed, pub])]), { mode: 0o600, flag: "wx" });
  } catch (e) {
    if (e.code === "EEXIST") throw new Error(`${file} already exists; refusing to overwrite a signing key`);
    throw e;
  }
  return b58encode(pub);
}

module.exports = { loadSigningKey, createKeyFile, b58encode };
