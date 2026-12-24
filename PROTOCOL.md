# The maker protocol

One WebSocket, JSON messages. You dial out, prove who you are, keep sending prices, and
answer when Hoyena asks you to sign a swap.

Messages about a pair or a fill carry a `chain`. `solana` is the only one makers can fill on today.
Leaving it out means `solana`, and any other is refused with the code `chain_not_enabled`.

`wss://hoyena-quote-api.onrender.com/v1/maker/stream`

## 1. Connect

Send your API key in the `x-api-key` header. Hoyena replies with a challenge:

```json
{ "type": "challenge", "challenge": "<text>", "makerId": "acme", "expiresInMs": 10000 }
```

Sign that text exactly as it arrived (its UTF-8 bytes, not what it decodes to) with your Ed25519
signing key, and send the signature in **base58**. If that key can move money, refuse to sign anything
longer than 64 characters: a real challenge is 44, and a Solana transaction is always longer.

```json
{ "type": "authenticate", "challenge": "<text>", "signature": "<base58>" }
```

You get `sessionAccepted`, with your pairs and limits. Send nothing else before it arrives, or the
connection is closed.

Hoyena sends `ping` every 15 seconds. Any message from you counts as an answer. After 45 seconds of
silence you are disconnected and your prices are dropped.

## 2. Send prices

```json
{ "type": "book", "chain": "solana", "base": "USDC", "quote": "IDRX", "seq": 1042, "expiresInSec": 15,
  "bids": [{ "price": "1.838671", "size": "100000000" }],
  "asks": [{ "price": "1.844196", "size": "100000000" }] }
```

- **Prices are in the tokens' smallest units.** Take the rate a person would write and multiply it by
  `10^(quote decimals - base decimals)`. USDC has 6 decimals and IDRX has 2, so 18,414 IDRX per USDC
  is `1.8414`. **Test with an IDRX pair**: the other tokens all have 6 decimals, which hides this
  mistake, and here it is a factor of 10,000.
- **Sizes** are whole numbers of the base token's smallest unit.
- `bids` are prices you buy the base token at, `asks` are prices you sell it at. Up to 5 levels each.
- **Send one at least every 2 seconds.** A book is only used for about 3 seconds after it arrives,
  whatever `expiresInSec` says (10 to 60).
- Each book **replaces** the last one for that pair.
- `seq` must go up every time. Start it from the clock, so a restart is never behind your last run.

Hoyena answers `bookAccepted`, or `bookRejected` with a `code` and a `message`. A rejected book does
not close the connection.

To stop quoting, send `{ "type": "pause", "chain": "solana", "pairs": ["USDC/IDRX"] }`. **A pause lasts until you send
`resume`** with the same shape, or disconnect. Books sent while paused are accepted but never used, so
send the new book and then `resume`. An empty book is refused and does not withdraw anything.

## 3. Sign a swap

You are asked when your price beats the pools and one of your levels covers the whole amount:

```json
{ "type": "signRequest", "chain": "solana", "fillId": "<id>", "deadlineMs": 10000,
  "pair": "USDC/IDRX", "side": "asks", "price": "1.844196", "size": "5000000",
  "counterAmount": "9220980", "seq": 1042,
  "takerBaseAccount": "<address>", "takerQuoteAccount": "<address>",
  "transaction": "<base64>" }
```

`side` is the side of **your** book: on `asks` you pay out `size` of the base token and receive
`counterAmount` of the quote token, and on `bids` it is the reverse. The transaction carries no
signatures, so you cannot submit it yourself.

**Do not trust the request. Check the transaction.** Before signing, make sure that:

1. `chain` is the one you quoted on, and `counterAmount` is `size x price`, rounded in your favour.
2. Exactly one transfer leaves your account: the right token, the exact amount, to the taker.
3. Exactly one transfer pays you: the right token, at least the agreed amount.
4. No other instruction lists your signing key, and you are not the fee payer. An instruction that only
   names your token accounts cannot move them, and some wallets add one to check the trade.
5. It uses no durable nonce, and no token instruction has an account you cannot name. Read
   lookup tables from the chain yourself, never from Hoyena.
6. You still want the trade at your current price.

`src/validate.js` does 2 to 5 (`checkFill`) and `src/last-look.js` does 6 (`lastLook`).

Answer within 10 seconds. Sign the transaction's message, and send this signature in **base64**, not
base58:

```json
{ "type": "signature", "fillId": "<id>", "signature": "<base64>" }
{ "type": "decline", "fillId": "<id>", "reason": "price_moved" }
```

## 4. Hear what happened

```json
{ "type": "outcome", "chain": "solana", "fillId": "<id>", "status": "confirmed", "txSignature": "<signature or null>" }
```

`status` is `confirmed`, `reverted`, `dropped`, `maker_declined` or `expired`. Ignore a `fillId` you do
not recognise.

## When Hoyena stops using you

- **Declines, timeouts and disconnects during a request** add up. Five stand you down for 5 minutes,
  then 10, 20 and 30. Each confirmed swap cuts the count by a fifth. A decline does not count if the
  user took more than 20 seconds to sign.
- **A signature that does not verify** takes you out until a person puts you back.
- **A price** more than 3% worse for the user than the market rate, or more than 5% better, is not used.
- **A level larger than your balance** is cut down to your balance.

`GET /v1/maker/status`, with your API key, shows your connection, prices, balances and standing.
