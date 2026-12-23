#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const { parseArgs } = require("util");
const { loadConfig } = require("./src/config");
const { createKeyFile, loadSigningKey } = require("./src/keys");

const USAGE = `Argonaut: quote stablecoin swaps on Hoyena from your own wallet

  node cli.js init            make a signing key and an argonaut.json to edit
  node cli.js run --dry-run   print the prices you would quote; sends nothing, needs no account
  node cli.js check           test your accounts, spending caps and price feeds
  node cli.js signup          print the details to send Hoyena; nothing in it is secret
  node cli.js run             go live

  --config <file>             use this file instead of ./argonaut.json

Secrets come from the environment, or from a .env file beside argonaut.json:
  HOYENA_MAKER_API_KEY   issued by Hoyena when you are signed up
  SOLANA_RPC_URL         recommended; the public endpoint is slow and rate limited
  RATE_API_KEY           only if your rate source needs a key
  PYTH_API_KEY           only for the pyth feed`;

function init(file) {
  if (fs.existsSync(file)) throw new Error(`${file} already exists`);
  const keyFile = path.join(path.dirname(file), "argonaut-key.json");
  const address = createKeyFile(keyFile);
  fs.copyFileSync(path.join(__dirname, "argonaut.example.json"), file, fs.constants.COPYFILE_EXCL);
  console.log(`Wrote ${file} and ${keyFile}. Keep the key file private.

Your bot's address: ${address}

Choose where your rate comes from:   "feed" in ${path.basename(file)}
See the prices it would quote now:   node cli.js run --dry-run
Then put your token accounts in ${path.basename(file)} and approve a spending cap for the address above.`);
}

/** The entry Hoyena adds for this maker. Public addresses only. */
function signup(config, address) {
  const accounts = {};
  for (const p of config.pairs) {
    for (const [symbol, account] of [[p.base, p.baseAccount], [p.quote, p.quoteAccount]]) {
      // The venue holds one account per token, so two would leave it checking the wrong one.
      if (accounts[symbol] && accounts[symbol] !== account) throw new Error(`use one ${symbol} account across all your pairs`);
      accounts[symbol] = account;
    }
  }
  return { chain: config.pairs[0].chain, signingKey: address, pairs: config.pairs.map((p) => p.pair), accounts, capabilities: ["quote", "fill"] };
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { config: { type: "string" }, "dry-run": { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) return console.log(USAGE);
  if (rest.length || !["init", "run", "check", "signup"].includes(command)) throw new Error(`unknown command\n\n${USAGE}`);

  const file = path.resolve(values.config || "argonaut.json");
  if (command === "init") return init(file);

  const envFile = path.join(path.dirname(file), ".env");
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const dryRun = !!values["dry-run"];
  if (!fs.existsSync(file)) throw new Error(`${file} does not exist; run "node cli.js init" first`);
  const config = loadConfig(file, { accountsRequired: !dryRun });

  if (command === "run") {
    const { run } = require("./src/run");
    const desk = await run(config, { signingKey: dryRun ? null : loadSigningKey(config.keyFile), dryRun });
    const stop = () => { desk.stop(); process.exit(0); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return undefined;
  }

  const { address } = loadSigningKey(config.keyFile);
  if (command === "signup") return console.log(JSON.stringify(signup(config, address), null, 2));

  const results = await require("./src/check").check(config, { signer: address });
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
