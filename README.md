# Argonaut

The market maker bot for [Hoyena](https://hoyena.vercel.app), which routes swaps between Asian
stablecoins and the dollar. You supply the tokens and choose a spread. When your price beats the
on-chain pools, Hoyena sends you the swap and you earn the spread.

- **You keep your tokens.** They stay in a wallet you made and control, and Hoyena never sees its key.
- **You approve every swap.** The bot checks each transaction itself, and declines anything that is
  not exactly the trade it quoted.
- **No server to expose.** It connects out, so it runs from a laptop, a Docker container or a small
  cloud worker.

It works on Solana today with USDC, USDT, XSGD, IDRX and MYRC. Needs Node 20.18 or later.

## Try it

```
git clone https://github.com/JustinBTran/argonaut
cd argonaut
npm install
node cli.js init
```

`init` makes `argonaut.json`, your settings, and an empty `argonaut-key.txt` for later. Set `feed` in
the settings to [your rate source](#choose-your-rate) — by hand, or from a page in your browser:

```
node cli.js desk
```

That one command is the whole thing: it prints a link, and the page it opens takes you from empty
settings to live prices and back. It shows what is in your settings, offers only the pairs and
sources this bot can use, and saves through the bot itself, so it cannot write settings the bot
would then refuse. It says which of the values in `.env` are set, tests your wallet and feeds, and
prints what to send Hoyena. When you are ready it starts the desk — a dry run, or live — and the
same page then watches it and stops it. Ctrl-C stops the desk and the page together.

Settings are read when the desk starts, so the page will not let you change them while one is
trading: stop it, change what you want, and start it again. That is two clicks and no restart.

It opens where you left off. With settings it accepts and nothing running, it says what it is about
to quote and offers to start, instead of asking you to fill the form in again — "Change settings" is
there if you want it. With a desk already running from this page, it goes straight to watching it.
With one running in another process, it says which process, and links to that desk's own page.

**It never asks for your wallet's key, and could not accept one.** A key belongs in a file on this
computer, not in a browser, where an extension, a password manager or a shared screen can reach it.
Paste yours into `argonaut-key.txt` yourself, or have the page make the bot
[a capped key](#use-a-capped-key) of its own, which is written here and never shown to the page.

`run` below is the same desk without the page, which is what a container or a server wants. Either
way, see the prices you would quote:

```
node cli.js run --dry-run
```

It sends nothing and needs no account or funds:

```json
{"event":"would_quote","chain":"solana","pair":"XSGD/USDC","buy":{"price":"0.767565","size":"100"},"sell":{"price":"0.769872","size":"100"}}
```

## Choose your rate

Argonaut quotes your spread around a market rate that **you** choose. There is no default. Check that
your source's terms allow this use: many do not let you build prices from their data or pass it on.

**An API you already use.** Say where the rate is, and Argonaut fills in the currency codes (XSGD is
`SGD`, USDC is `USD`):

```json
"feed": {
  "type": "http",
  "url": "https://rates.example.com/latest?from={BASE}&to={QUOTE}",
  "path": "data.rate",
  "timePath": "data.updated_at",
  "headers": { "authorization": "Bearer {KEY}" }
}
```

| | |
|---|---|
| `{BASE}`, `{QUOTE}` | For a source that gives a rate between two currencies. It should be how much `{QUOTE}` one `{BASE}` buys. |
| `{CURRENCY}` | For a source that gives each currency per US dollar, like `"path": "rates.{CURRENCY}"`. |
| `{KEY}` | Replaced with `RATE_API_KEY` from your `.env` file, to keep your key out of the settings. |
| `timePath` | Where the source says when its rate is from. Without it, the bot cannot tell if the source is repeating an old rate. |
| `everySec` | How often to ask, in seconds. 10 unless you set it. Raise it if your plan limits requests. |
| `maxAgeSec` | Stop quoting when the rate is older than this. Three times `everySec` unless you set it, and at least 20. |

**Your own server.** Leave out `path`, and return this. The last two are optional:

```json
{ "rates": { "XSGD/USDC": "0.7687" }, "timestamp": 1797969475000, "degraded": false }
```

**Pyth.** `"feed": { "type": "pyth" }`, with `PYTH_API_KEY` in `.env`. It stops when the currency
market closes for the weekend. The key is
[paid after a trial](https://docs.pyth.network/price-feeds/core/upgrade/preparing).

**Coinbase.** `"feed": { "type": "coinbase" }`. It needs no key and gives no timestamp. Read
[Coinbase's market data terms](https://www.coinbase.com/legal/market_data) first, because they restrict
making prices from its data.

Look at the prices in the dry run before going further. If they are upside down, swap `{BASE}` and
`{QUOTE}`.

## Go live

**1. Make a wallet just for trading.** Use Phantom or any Solana wallet app, and give it its own
recovery phrase, separate from your other wallets. Send it the tokens you want to trade, plus a little
SOL so you can move them out again later. The bot itself needs no SOL.

It needs some of both tokens in your pair, even if you only want to sell one. Any amount will do for
the other, because that is what opens an account to be paid into.

**2. Give the bot its key.** Export the wallet's private key from the app and paste it into
`argonaut-key.txt`.

> **Never use your main wallet, and only put in what you are willing to trade with.** Whoever gets
> `argonaut-key.txt` can take everything in that wallet. Do not send the file to anybody, Hoyena
> included. If you would rather the bot could not touch everything, [use a capped key](#use-a-capped-key).

**3. Check your setup.**

```
node cli.js check
```

This shows your trading wallet's address, tests it and your price feeds, and says how to fix anything
that is wrong.

**4. Sign up.** Run `node cli.js signup` and send what it prints to
[@HoyenaFx](https://x.com/HoyenaFx). It holds only public addresses. You get back an API key. Put it
in a file named `.env` next to `argonaut.json`:

```
HOYENA_MAKER_API_KEY=...
SOLANA_RPC_URL=...
```

`SOLANA_RPC_URL` is optional but worth setting. The public endpoint is rate limited, and the bot reads
your balances through it.

**5. Start it.** `node cli.js run`. It prints a link to [its page](#see-what-it-is-doing), which should
say it is quoting. Ctrl-C stops it, and Hoyena drops your prices as soon as it disconnects.

## See what it is doing

`run` prints a link to a page in your browser: whether the bot is quoting, or why not, your prices beside
the market rate, what you have left to trade, and recent swaps. It works in a dry run too.

You can stop trading from the page, and nothing else. Settings stay in `argonaut.json`, and your keys are
never sent to the page. The bot serves it from your own computer, and no other computer can open it.
The link changes each time the bot starts. Keep it to yourself, because whoever has it on this computer
can stop your bot.

`--port` moves the page from 4400, and `--no-page` runs without it. Both work for `desk` too, which
serves the settings form on that port and this page at `/monitor`.

## Settings

Each entry in `pairs` is one pair to quote:

| | Default | |
|---|---|---|
| `chain` | | `solana`, the only chain so far. |
| `pair` | | Any two of the tokens above, like `XSGD/USDC`. Prices are in the second token. |
| `sides` | `both` | `buy` only buys the first token, `sell` only sells it. |
| `size` | | The most to trade in one swap, in the first token. |
| `spreadBps` | 20 | The gap between your buy and sell price. 20 means 0.10% either side of the market rate. |

The rest apply to every pair:

| | Default | |
|---|---|---|
| `feed` | | [Where your rate comes from](#choose-your-rate). |
| `maxJumpBps` | 50 | Stop quoting a pair when its rate moves more than this within five minutes. It starts again once the rate has held steady for five minutes. You can lower it but not raise it. |
| `secondFeed` | none | A second source to compare the first with, set up the same way. |
| `maxFeedGapBps` | 100 | With a `secondFeed`, stop quoting while the two are further apart than this. |
| `keyFile` | `argonaut-key.txt` | The private key the bot signs with: the text a wallet exports, or a Solana key file. |
| `wallet` | the key's own | The wallet that holds your tokens. Only for a [capped key](#use-a-capped-key). |
| `venueUrl`, `rpcUrl` | Hoyena, public Solana | |

## Use a capped key

Your tokens can stay in a wallet whose key never touches this computer. The bot then signs with a key
of its own that holds nothing and can spend only what you approve. It takes more setup, and you
approve again as the cap is used up.

1. Leave `argonaut-key.txt` empty and run `node cli.js capped-key`. It writes a new key there and
   prints the bot's address.
2. Set `"wallet"` in `argonaut.json`, beside `feed`, to the address of the wallet that holds your tokens.
3. From that wallet, approve the bot for each token, using Solana's
   [`spl-token`](https://solana.com/docs/references/spl-token-cli) tool:

   ```
   spl-token approve <token account> <amount> <the bot's address>
   ```

   `spl-token accounts -v` lists your token accounts. The amount is in whole tokens.

The amount is the most the bot can ever spend from that account, and it runs down as swaps fill. A new
approval **replaces** the old cap rather than adding to it. `spl-token revoke <token account>` cuts the
bot off. Do not send tokens to the bot's address.

## Keep it running

With Docker, put `argonaut.json`, the key file and `.env` in one folder that the container's user (uid
1000) can read:

```
docker build -t hoyena-argonaut .
docker run -d --restart unless-stopped -v "$PWD/my-argonaut:/data:ro" hoyena-argonaut
```

The page cannot be reached from outside the container, so use the log there.

The bot reconnects by itself when the connection drops. Run only one copy per key: two would
overwrite each other's prices. A desk writes `.argonaut.lock` beside your settings while it runs, so
a second one started from the same folder — in another terminal, or from the page — is refused and
told where the first one is. A desk that was killed outright leaves that file behind; the next one
checks whether the process is still there and takes it over if it is not. The file cannot catch the
same key run from another folder or another machine, so that part is still yours to watch. It logs one JSON object per line. The ones to watch:

| Event | Meaning |
|---|---|
| `maker_desk_paused` | It stopped quoting a pair, and why. `maker_desk_resumed` follows when it starts again. |
| `maker_desk_refused` | Hoyena turned the connection away, and why. |
| `maker_desk_declined` | It turned a swap down. Five of these stand you down for five minutes, then longer. |
| `maker_desk_outcome` | What became of a swap it signed. |

## What can go wrong

You are trading your own money, and this software comes with no warranty.

- **A stablecoin can lose its peg.** The feeds report currency rates, not token prices. If XSGD fell
  below one Singapore dollar, the bot would keep buying it at full price until your other token ran out.
  Only trade what you can afford to lose, and stop the bot if you see news about an issuer.
- **The rate can be wrong.** The jump check catches a sudden change, not a source that goes wrong and
  stays wrong. Unless you set a `secondFeed`, you are trusting one source.
- **The market can move faster than you.** Someone may take your price just before it updates. The
  spread is what pays you for that, so widen it in volatile times.
- **Your inventory drifts.** If everyone buys the same token you run out of it, and refilling is up to
  you.
- **A leaked key** can take everything in the trading wallet. If you think it has leaked, stop the bot
  and move your tokens to a new wallet at once. With a capped key it can spend what is left of your
  caps, so revoke them.

## Write your own

You do not need this bot to be a maker. [PROTOCOL.md](PROTOCOL.md) describes the connection, in any
language. If you use JavaScript, take [`src/validate.js`](src/validate.js): it is the check that a transaction does what was
agreed and nothing else, and it has no dependencies. [DESIGN.md](DESIGN.md) explains why each check
is there.

## License

[Apache-2.0](LICENSE).
