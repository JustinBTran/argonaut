#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const { parseArgs } = require("util");
const { loadConfig } = require("./src/config");
const { withAccounts } = require("./src/chain");
const { startPage, DEFAULT_PORT } = require("./src/page");
const { createEmptyKeyFile, createKeyFile, loadSigningKey } = require("./src/keys");
const lockFile = require("./src/lock");

const USAGE = `Argonaut: quote stablecoin swaps on Hoyena from your own wallet

  node cli.js init            make an argonaut.json to edit and an empty file for your key
  node cli.js desk            do all of it from a page in your browser: settings, then start and watch
  node cli.js run --dry-run   print the prices you would quote; sends nothing, needs no account
  node cli.js check           test your wallet and price feeds
  node cli.js signup          print the details to send Hoyena; nothing in it is secret
  node cli.js run             go live
  node cli.js capped-key      optional: make a key that can spend only what another wallet approves

  --config <file>             use this file instead of ./argonaut.json
  --port <number>             where "run" puts its page for your browser; 4400 unless you set it
  --no-page                   run without the page

Secrets come from the environment, or from a .env file beside argonaut.json:
  HOYENA_MAKER_API_KEY   issued by Hoyena when you are signed up
  SOLANA_RPC_URL         recommended; the public endpoint is slow and rate limited
  RATE_API_KEY           only if your rate source needs a key
  PYTH_API_KEY           only for the pyth feed`;

function init(file) {
  const keyFile = path.join(path.dirname(file), "argonaut-key.txt");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.copyFileSync(path.join(__dirname, "argonaut.example.json"), file, fs.constants.COPYFILE_EXCL);
  } catch (e) { throw e.code === "EEXIST" ? new Error(`${file} already exists`) : e; }
  createEmptyKeyFile(keyFile);
  console.log(`Wrote ${file} and ${keyFile}.

1. Choose your pair, spread and rate source in ${path.basename(file)}, then see the prices you would
   quote with: node cli.js run --dry-run
2. Make a NEW wallet for trading, never your main one, and paste its private key into
   ${path.basename(keyFile)}. Whoever has that file can take everything in the wallet.
3. Send it the tokens you want to trade, then run: node cli.js check`);
}

function cappedKey(config) {
  const address = createKeyFile(config.keyFile);
  console.log(`Wrote ${config.keyFile}.

The bot's address: ${address}

It holds no money. Set "wallet" in your settings to the address of the wallet that does, and approve
the bot's address from that wallet: see "Use a capped key" in the README.`);
}

/** The entry Hoyena adds for this maker. Public addresses only. */
function signup(config, address) {
  const accounts = Object.fromEntries(config.pairs.flatMap((p) => [[p.base, p.baseAccount], [p.quote, p.quoteAccount]]));
  return { chain: config.pairs[0].chain, signingKey: address, pairs: config.pairs.map((p) => p.pair), accounts, capabilities: ["quote", "fill"] };
}

/** The page that is a desk's whole life: settings, then starting, watching and stopping.
 *
 *  Each answer is what the equivalent command does, so what an operator sees in a browser cannot
 *  drift from what they would see in a terminal. */
function serveDesk(file, port) {
  const setup = require("./src/setup");
  const { createConsole } = require("./src/console");
  const desk = createConsole(file);
  const ready = () => {
    const config = loadConfig(file);
    const signingKey = loadSigningKey(config.keyFile);
    return { config, signingKey };
  };
  return startPage({
    port,
    desk,
    setup: {
      state: () => ({ ...setup.state(file), elsewhere: desk.elsewhere() }),
      save: (settings) => setup.save(file, settings),
      makeCappedKey: () => setup.makeCappedKey(file),
      async check() {
        const { config, signingKey } = ready();
        const withAccountsConfig = await withAccounts(config, signingKey.address);
        return {
          wallet: withAccountsConfig.wallet,
          signer: signingKey.address,
          results: await require("./src/check").check(withAccountsConfig, { signer: signingKey.address }),
        };
      },
      async signup() {
        const { config, signingKey } = ready();
        return signup(await withAccounts(config, signingKey.address), signingKey.address);
      },
    },
  }).then((page) => {
    desk.describe({ page: page.url });
    console.log(`Your desk, in a browser on this computer: ${page.url}

Set it up there, start it when you are ready, and watch it from the same page. Keep that link to
yourself: whoever opens it on this computer can change your settings and start your desk. It
changes each time this starts. Ctrl-C stops the desk and this page together.`);
    const bye = () => { desk.stop(); page.close(); process.exit(0); };
    process.once("SIGINT", bye);
    process.once("SIGTERM", bye);
    return undefined;
  });
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { config: { type: "string" }, "dry-run": { type: "boolean" }, port: { type: "string" }, "no-page": { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) return console.log(USAGE);
  if (rest.length || !["init", "desk", "run", "check", "signup", "capped-key"].includes(command)) throw new Error(`unknown command\n\n${USAGE}`);

  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port must be a number between 1 and 65535");

  const file = path.resolve(values.config || "argonaut.json");
  if (command === "init") return init(file);

  const envFile = path.join(path.dirname(file), ".env");
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

  // Before `run`, because this is the one command that must work with no settings yet, settings
  // that do not load, or no key: putting it after `loadConfig` would mean the page that exists to
  // fix a broken file could not start while the file was broken.
  if (command === "desk") return serveDesk(file, port);
  const dryRun = !!values["dry-run"];
  if (!fs.existsSync(file)) throw new Error(`${file} does not exist; run "node cli.js init" first`);
  const config = loadConfig(file);
  if (command === "capped-key") return cappedKey(config);
  const signingKey = dryRun ? null : loadSigningKey(config.keyFile);
  const ready = dryRun ? config : await withAccounts(config, signingKey.address);

  if (command === "run") {
    const { run } = require("./src/run");
    // Before anything connects. `run` and the page's own start share this file, so a desk started
    // in a terminal and one started from a browser cannot both be live on the same key.
    const lock = lockFile.take(file, { dryRun, signer: dryRun ? null : signingKey.address, command: "run" });
    let desk;
    try {
      desk = await run(ready, { signingKey, dryRun });
    } catch (e) {
      lock.release();
      throw e;
    }
    const stop = () => { desk.stop(); lock.release(); process.exit(0); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    if (!values["no-page"]) {
      // The log is on stdout, one JSON object per line, so this goes beside it and not into it.
      try {
        const page = await startPage({ status: desk.status, halt: desk.halt, port });
        // Written into the lock so that `desk`, finding this one already running, can send an
        // operator to the page that is actually watching it rather than only naming a pid.
        lock.describe({ page: page.url });
        console.error(`\nSee your bot in a browser on this computer: ${page.url}\n`);
      } catch (e) {
        console.error(`The bot is running, but its page could not start: ${e.message}`);
      }
    }
    return undefined;
  }

  const { address } = signingKey;
  if (command === "signup") return console.log(JSON.stringify(signup(ready, address), null, 2));

  const results = await require("./src/check").check(ready, { signer: address });
  console.log(`Trading wallet: ${ready.wallet}\n`);
  for (const r of results) console.log(`${r.ok ? "ok  " : "FAIL"}  ${r.what}${r.fix ? `\n      ${r.fix}` : ""}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `\n${failed} to fix before going live.` : "\nReady to go live.");
  process.exitCode = failed ? 1 : 0;
  return undefined;
}

module.exports = { signup };

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
