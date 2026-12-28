// What the setup page is allowed to read and change, with the bot not yet running.
//
// Everything here is about one file -- argonaut.json -- and the key file beside it. The page can
// read them, check what the operator typed, and write settings back. It cannot read a secret: the
// values in .env and the signing key itself never leave this process, because a browser is one
// extension, one autofill and one shared screen away from being somebody else's window onto them.
// What the page is told about a secret is whether it is set, never what it says.
//
// The page is also not a second opinion on what is valid. It checks what it is about to save by
// running `readConfig`, the same function the bot runs at startup, so there is no way for the page
// to accept settings the bot would then refuse -- which is the whole point of having it.
"use strict";

const fs = require("fs");
const path = require("path");
const { readConfig } = require("./config");
const { TOKENS } = require("./tokens");
const { FEED_TYPES } = require("./feeds");
const { createEmptyKeyFile, createKeyFile, loadSigningKey } = require("./keys");

// Named so the page can say which of these is missing. The names are not secret; the values are,
// and nothing here ever reads one.
const SECRETS = [
  { name: "HOYENA_MAKER_API_KEY", why: "issued by Hoyena once you are signed up; the bot cannot connect without it" },
  { name: "SOLANA_RPC_URL", why: "recommended: the public endpoint is slow and rate limited" },
  { name: "RATE_API_KEY", why: "only if your rate source needs a key" },
  { name: "PYTH_API_KEY", why: "only for the pyth feed" },
];

// A settings file an operator has not touched yet. Deliberately not the example file: that one
// carries YOUR_RATE_URL, which is a placeholder the bot refuses, and the page should open on
// something that says "choose a feed" rather than something that looks filled in and is not.
const STARTING_POINT = {
  pairs: [{ chain: "solana", pair: "XSGD/USDC", sides: "both", size: "100", spreadBps: 20 }],
};

const MAX_SETTINGS_BYTES = 64 * 1024;

/** The settings as they are on disk: what is there, and what the bot thinks of it. */
function readSettings(file, { env = process.env } = {}) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    return { exists: false, settings: STARTING_POINT, problem: null };
  }
  let settings;
  try {
    settings = JSON.parse(text);
  } catch (e) {
    // Handed back as text, so the page can show what is in the file rather than pretending the
    // file is empty and offering to overwrite it with defaults.
    return { exists: true, settings: null, text, problem: `${path.basename(file)} is not valid JSON: ${e.message}` };
  }
  return { exists: true, settings, problem: problemWith(settings, { file, env }) };
}

/** What the bot would say about these settings, or null if it would accept them. */
function problemWith(settings, { file, env = process.env } = {}) {
  try {
    readConfig(settings, { file, env });
    return null;
  } catch (e) {
    return e.message;
  }
}

/** The key file's state, and the address it gives, without the key leaving this process. */
function readKeyFile(file) {
  const where = { path: file, name: path.basename(file) };
  let text;
  try {
    text = fs.readFileSync(file, "utf8").trim();
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    return { ...where, exists: false, empty: true, address: null, problem: null };
  }
  if (!text) return { ...where, exists: true, empty: true, address: null, problem: null };
  try {
    return { ...where, exists: true, empty: false, address: loadSigningKey(file).address, problem: null };
  } catch (e) {
    return { ...where, exists: true, empty: false, address: null, problem: e.message };
  }
}

/** Where the key file is, from settings that may not be usable yet.
 *
 *  `readConfig` is what resolves `keyFile` against the settings file's folder, but it only answers
 *  for settings it accepts -- and this page exists to be open while they are still wrong. So the
 *  same resolution is done by hand when it cannot be asked for. */
function resolveKeyFile(file, settings, env) {
  try {
    return readConfig(settings, { file, env }).keyFile;
  } catch {
    return path.resolve(path.dirname(file), (settings && settings.keyFile) || "argonaut-key.txt");
  }
}

/** Everything the setup page draws itself from. No secret is in here, by construction. */
function state(file, { env = process.env } = {}) {
  const { exists, settings, text, problem } = readSettings(file, { env });
  const keyFile = resolveKeyFile(file, settings, env);
  return {
    file,
    name: path.basename(file),
    folder: path.dirname(file),
    exists,
    settings,
    text: text || null,
    problem,
    // Nothing is wrong with settings that do not exist yet, but they are not ready either: the
    // bot has nothing to read, so saying "ready" would offer the next step before there is one.
    ready: exists && !!settings && !problem,
    key: readKeyFile(keyFile),
    // What a pair may name, so the page offers tokens rather than asking for a mint.
    tokens: Object.fromEntries(Object.entries(TOKENS)
      .map(([chain, list]) => [chain, Object.entries(list).map(([symbol, t]) => ({ symbol, decimals: t.decimals, currency: t.currency }))])),
    feedTypes: FEED_TYPES,
    secrets: SECRETS.map((s) => ({ ...s, set: !!env[s.name] })),
  };
}

/** Write settings the bot would accept, or refuse and change nothing.
 *
 *  Written through a temporary file in the same folder and renamed, so a crash or a full disk
 *  cannot leave half a settings file where the bot will read it at its next start. */
function save(file, settings, { env = process.env } = {}) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("settings must be an object");
  }
  const problem = problemWith(settings, { file, env });
  if (problem) throw new Error(problem);
  const text = `${JSON.stringify(settings, null, 2)}\n`;
  if (Buffer.byteLength(text) > MAX_SETTINGS_BYTES) throw new Error("those settings are too large to be real");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(temp, text, { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (e) {
    try { fs.unlinkSync(temp); } catch { /* nothing to undo */ }
    throw e;
  }
  // The key file is made empty beside the settings, as `init` does, so the next step has
  // somewhere to go and the operator can see which file to fill in.
  const { key } = state(file, { env });
  if (!key.exists) createEmptyKeyFile(key.path);
  return state(file, { env });
}

/** Make the bot a signing key of its own: a capped delegate that holds nothing.
 *
 *  Refused when the file already has something in it. Overwriting a key from a button in a browser
 *  is how somebody loses a wallet, and the one thing this page must never do is make that easy. */
function makeCappedKey(file, { env = process.env } = {}) {
  const { key } = state(file, { env });
  if (!key.empty) {
    throw new Error(`${key.name} already has a key in it; move it aside yourself if you mean to replace it`);
  }
  const address = createKeyFile(key.path);
  return { address, state: state(file, { env }) };
}

module.exports = {
  state, readSettings, readKeyFile, problemWith, save, makeCappedKey,
  SECRETS, STARTING_POINT, MAX_SETTINGS_BYTES,
};
