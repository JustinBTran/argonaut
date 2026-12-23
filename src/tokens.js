// The tokens a pair may name, so an operator writes "USDC" rather than a mint and its decimals.
//
// The mints are the ones Hoyena routes. IDRX has a second mint on Solana that nothing trades, which
// is one more reason not to have people paste them. `currency` is what the price feeds look up.
// CADD is left out: it is a Token-2022 token, and the checker refuses those (see validate.js).
"use strict";

// By chain, because the same token has a different address on each.
const TOKENS = {
  solana: {
    USDC: { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6, currency: "USD" },
    USDT: { mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", decimals: 6, currency: "USD" },
    XSGD: { mint: "71S9cppWipeUEQDFngYwxjoxB6Sz1MUqX72byLsVYJqy", decimals: 6, currency: "SGD" },
    IDRX: { mint: "idrxZcP8xiKkYk6XGD4uz1dxEYCWSgKDHqgjsBbwDur", decimals: 2, currency: "IDR" },
    MYRC: { mint: "myrcAs6bpP2g5oGHZ3qpgrfZQAFkbo9KUHdqYDXMjGv", decimals: 6, currency: "MYR" },
  },
};

module.exports = { TOKENS };
