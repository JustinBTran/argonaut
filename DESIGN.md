# Why Argonaut is built the way it is

To run it, see [README.md](README.md). To write your own, see [PROTOCOL.md](PROTOCOL.md).

| In `src/` | |
|---|---|
| `validate.js` | Checks that a transaction does what was agreed. The most security-critical file here. |
| `last-look.js` | Decides whether you still want the trade at your current price. |
| `desk.js` | Publishes prices and answers sign requests, using both of the above. |
| `feeds.js`, `prices.js` | Where rates come from, the jump check, and converting to Hoyena's units. |
| `status.js`, `page.js` | What the bot is doing in plain words, and the page that shows it. The page itself is in `page/`. |
| `chain.js`, `connection.js`, `keys.js` | Solana, the connection to Hoyena, and the signing key. |
| `config.js`, `check.js`, `run.js` | The settings file, the setup check, and wiring it together. |

## Nothing Hoyena sends is trusted

Whoever builds the transaction is not the one whose money is at risk. A maker that signs whatever it
is handed has written a blank cheque. So the bot works out every consequence of a sign request
itself, in this order:

1. **The numbers agree.** The counter-amount must be `size x price`, rounded your way. Recomputed,
   never copied from the request.
2. **The transaction does exactly that**, read from its bytes by `validate.js`.
3. **You still want the trade**, compared by `last-look.js` with the price you show now, not the one
   the request cites.

## What `validate.js` checks

1. **You are not the fee payer.**
2. **None of your accounts comes from a lookup table.**
3. **No durable nonce.** One would keep your signature usable for days, at an old price.
4. **The blockhash is recent**, when the caller says which ones are. The bot asks the chain instead.
5. **Every account that matters can be named.** Some transactions list accounts in a table stored on
   chain. The bot reads those tables itself, because a table supplied with the request could say
   anything. A token instruction with an account it cannot name is a decline.
6. **Exactly one transfer leaves**, with the right token, amount and destination.
7. **Exactly one transfer arrives**, for at least the agreed amount.
8. **Nothing else can act as you.** Your tokens can only move in an instruction that is handed the bot's
   key, so any other instruction holding it is a decline, whatever program it is for. Instructions that
   only name your token accounts are allowed: some wallets add one that reads your balance, to check
   the trade came out as shown.

Changes to who controls your account are refused by name, because they would outlive the swap.
Token-2022 is refused too: a transfer fee or hook means the amount that arrives may not be the amount
sent.

It declines instead of throwing, and it neither fetches anything nor holds a key.

## Prices

A Hoyena price is in the tokens' smallest units, so a rate has to be multiplied by
`10^(quote decimals - base decimals)`. For tokens with the same decimals that is 1, which hides a
missing conversion until the first IDRX pair, where it is a factor of 10,000. The bot logs the factor
for each pair when it starts.

**The jump check** compares each reading with every one from the last five minutes, so a slide in small
steps counts as well as a leap. It also compares it with the reading just before, however old, so a
move while the feed was down is seen. It is asked again just before signing, because the old price
stays up until the next update.

**A second source that disagrees** stops the bot. There is no telling which of the two is wrong, and
quoting the wrong one is how a maker gets emptied.

## Stopping

An empty price list is refused by Hoyena and leaves your last one standing, so the bot sends `pause`.
A pause outlasts its reason, so the bot sends `resume` after its next price. It says both again on each
new connection.

It also refuses to sign against a price older than the expiry it published.

## Money

- **The bot signs with a trading wallet's own key** unless you give it a capped one. That is how most
  bots of this kind work, and it means nothing to approve. The cost is that a leaked key can empty the
  wallet, so the wallet should hold only what you trade.
- **So nothing but the swap may be signed with it.** Check 5 above refuses any other instruction that
  is given the key, which covers your SOL and tokens the swap does not mention. The connection
  challenge is only signed if it is 64 characters or fewer, because the smallest Solana transaction is
  longer: otherwise a "challenge" could be a transfer in disguise.
- **Token accounts are worked out, not configured.** Every wallet app keeps a token at the same
  address, so asking for it would only add a way to get it wrong.
- **Sizes follow your balance, and your cap if you use one.** Selling pays out the first token of a pair and buying pays out
  the second, so each side is limited by a different account.
- **A signed swap is held against your balance** until Hoyena reports it, so two swaps cannot spend the
  same tokens.

## When the chain cannot be asked

If the bot cannot find out whether a blockhash is still good, it signs. A transaction with a dead
blockhash can never run, so signing one costs nothing, while declining a live one costs a trade.

## Two signature formats

The answer to the challenge is base58, Solana's usual form for a signature. A swap signature is base64,
because it goes into a base64 transaction. Mixing them up looks exactly like using the wrong key.
