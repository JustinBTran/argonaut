// What a market maker checks before it signs.
//
// A maker is handed an unsigned transaction and asked to sign it. Signing says "I agree to pay
// out exactly this, in exchange for exactly that". Everything in this file exists because the
// party asking is not the party at risk: the transaction was assembled by somebody else, and a
// maker that signs whatever it is handed has written a blank cheque against its own inventory.
//
// So nothing here trusts the message, including the parts that look like bookkeeping. The checks
// are deliberately about the maker's own exposure rather than about the swap being sensible: a
// transaction can be a perfectly ordinary swap and still take more from the maker than agreed.
//
// They are also written as properties of the bytes rather than as lists of what is allowed to be
// in them. A list of permitted programs has to be updated whenever a wallet ships a new habit,
// and until it is, every maker behind that wallet is declining real fills. See THE RULE in
// `inspect` for the property that replaced the list.
//
// This is meant to be read by the people running a maker, and to be run by them unmodified.
// It takes a transaction and the fill that was agreed, and answers pass or a named reason. It
// never signs anything and never holds a key.
"use strict";

// SPL Token. Token-2022 is deliberately absent: its transfer-fee and transfer-hook extensions
// mean the amount that arrives is not always the amount sent, and an exact-amount fill cannot be
// checked against a transfer whose outcome depends on an extension this file does not read. A
// mint on Token-2022 is refused rather than approximated.
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

// SPL Token instruction tags, from the program's own enum order.
const IX_TRANSFER = 3;          // Transfer: no mint, no decimals -- not accepted here, see below
const IX_APPROVE = 4;
const IX_REVOKE = 5;
const IX_SET_AUTHORITY = 6;
const IX_CLOSE_ACCOUNT = 9;
const IX_TRANSFER_CHECKED = 12; // TransferChecked: names the mint and the decimals
const IX_APPROVE_CHECKED = 13;

// System program instruction tags.
const SYS_ADVANCE_NONCE = 4;

/** Every reason this can decline, so a caller can switch on them rather than on message text. */
const REASONS = {
  NOT_V0: "not_a_versioned_message",
  UNREADABLE: "message_unreadable",
  MAKER_IS_FEE_PAYER: "maker_is_fee_payer",
  MAKER_ACCOUNT_FROM_LOOKUP_TABLE: "maker_account_from_lookup_table",
  UNINSPECTABLE_ACCOUNTS: "message_uses_accounts_this_cannot_see",
  NO_OUTGOING_TRANSFER: "no_outgoing_transfer_from_maker",
  MANY_OUTGOING_TRANSFERS: "more_than_one_outgoing_transfer_from_maker",
  OUTGOING_WRONG_MINT: "outgoing_transfer_has_the_wrong_mint",
  OUTGOING_WRONG_AMOUNT: "outgoing_transfer_is_not_the_agreed_amount",
  OUTGOING_WRONG_DESTINATION: "outgoing_transfer_goes_somewhere_else",
  OUTGOING_NOT_CHECKED: "outgoing_transfer_does_not_name_its_mint",
  NO_INCOMING_TRANSFER: "nothing_pays_the_maker",
  MANY_INCOMING_TRANSFERS: "more_than_one_transfer_pays_the_maker",
  INCOMING_WRONG_MINT: "incoming_transfer_has_the_wrong_mint",
  INCOMING_SHORT: "incoming_transfer_is_less_than_agreed",
  MAKER_AUTHORITY_ELSEWHERE: "another_instruction_can_act_as_the_maker",
  DURABLE_NONCE: "message_uses_a_durable_nonce",
  STALE_BLOCKHASH: "blockhash_is_not_recent",
  TOKEN_2022: "mint_is_token_2022",
  DELEGATION_CHANGE: "message_changes_the_maker_account_authority",
};

class FillCheck {
  constructor(ok, reason = null, detail = null) {
    this.ok = ok;
    this.reason = reason;
    this.detail = detail;
  }
  static pass(detail = null) { return new FillCheck(true, null, detail); }
  static fail(reason, detail = null) { return new FillCheck(false, reason, detail); }
}

const u64 = (bytes, at) => {
  let n = 0n;
  for (let i = 7; i >= 0; i--) n = (n << 8n) | BigInt(bytes[at + i]);
  return n;
};

/**
 * Should this maker sign this message?
 *
 *   tx        the unsigned transaction, base64, or a web3.js VersionedTransaction
 *   expect    what was agreed:
 *               makerKey        the maker's signing key (the capped delegate), base58
 *               makerAccounts   every token account of the maker's that may appear, base58
 *               payOut          { mint, amount, destination }  what the maker gives, base units
 *               receive         { mint, amount }               what the maker is paid, base units
 *                               `amount` is a MINIMUM: more is fine, less is not
 *   opts      web3              @solana/web3.js, injected so this file takes no dependency
 *             recentBlockhashes optional list of blockhashes considered current
 *             lookupTables      optional `{ tableAddress: [addresses...] }` the caller has read.
 *                               Without it, a message that uses any lookup-table account is
 *                               declined, because an account this cannot name cannot be shown
 *                               not to be the maker's.
 *
 * Returns a FillCheck. Never throws for anything about the message itself: an unreadable
 * message is a decline, not an exception, because an exception in a maker's signing path is an
 * outage and a decline is a missed trade.
 */
function checkFill(tx, expect, { web3, recentBlockhashes = null, lookupTables = null } = {}) {
  if (!web3 || !web3.VersionedTransaction) {
    // The one thing that IS thrown: being called wrong is a programming error in the maker's own
    // code, and failing quietly here would mean signing without checking.
    throw new Error("checkFill needs @solana/web3.js passed in as opts.web3");
  }
  let message;
  try {
    const parsed = typeof tx === "string"
      ? web3.VersionedTransaction.deserialize(Buffer.from(tx, "base64"))
      : tx;
    message = parsed.message;
    if (message.version !== 0) return FillCheck.fail(REASONS.NOT_V0, `version ${message.version}`);
  } catch (e) {
    return FillCheck.fail(REASONS.UNREADABLE, e.message);
  }

  try {
    return inspect(message, expect, { web3, recentBlockhashes, lookupTables });
  } catch (e) {
    // Any surprise in the shape of the message is a decline. A maker declining a fill it could
    // not read loses one trade; a maker signing one it could not read loses inventory.
    return FillCheck.fail(REASONS.UNREADABLE, e.message);
  }
}

function inspect(message, expect, { recentBlockhashes, lookupTables }) {
  const makerKey = String(expect.makerKey);
  const makerAccounts = new Set((expect.makerAccounts || []).map(String));
  // The signing key itself counts as the maker's: an instruction naming it is naming the maker.
  const makerOwned = new Set([makerKey, ...makerAccounts]);

  const statics = message.staticAccountKeys.map((k) => k.toBase58());

  // CHECK 1 -- the maker does not pay the fee.
  //
  // The fee payer is index 0 and is always a required signer. A maker as fee payer is paying for
  // somebody else's transaction, and more to the point it is on the hook for every retry of it.
  if (statics[0] === makerKey) return FillCheck.fail(REASONS.MAKER_IS_FEE_PAYER);

  // CHECK 2 -- every maker account is written out in full.
  //
  // An account index beyond the static keys is resolved from a lookup table: an account chosen
  // by whoever assembled this message, fetched from a chain this file is not reading. The maker
  // would be agreeing to move funds between accounts it cannot see from the bytes in front of
  // it. So any maker account that is NOT a static key is a decline -- and so is a lookup table
  // that happens to contain one, which is why the check is on the resolved name, not the index.
  const lookups = message.addressTableLookups || [];
  const resolved = resolveNames(message, statics, lookupTables);
  for (let i = statics.length; i < resolved.length; i++) {
    if (resolved[i] && makerOwned.has(resolved[i])) {
      return FillCheck.fail(REASONS.MAKER_ACCOUNT_FROM_LOOKUP_TABLE, resolved[i]);
    }
  }

  // CHECK 3 -- a durable nonce means this message does not expire.
  //
  // A nonce-advancing instruction first makes the transaction valid indefinitely, so a maker's
  // signature could be held and used days later, at a price from the past. The whole safety of a
  // short-lived quote rests on the message expiring with its blockhash.
  // Built once, with every account named where it can be. A programId can only resolve to null
  // if the instruction's PROGRAM came from a lookup table, which a v0 message cannot express --
  // program ids are required to be static keys. If one ever were null it would match none of the
  // token-program comparisons below, so it could not be mistaken for a transfer; the sweep over
  // account indexes would not catch it, which is why this does not claim that it would.
  const instructions = message.compiledInstructions.map((ix) => ({
    programId: resolved[ix.programIdIndex] || null,
    accounts: ix.accountKeyIndexes.map((n) => resolved[n] || null),
    data: Buffer.from(ix.data),
  }));
  // THE RULE the two broad checks below are built on, and the reason neither carries a list of
  // permitted programs.
  //
  // An instruction can move the maker's tokens only if the maker's signing key appears in THAT
  // instruction's own account list. Two runtime rules give this, and neither is a claim about how
  // some particular program behaves:
  //
  //   - Only an account's owning program can mutate it. A token account named by anything other
  //     than SPL Token is being read. The units in it can only move by SPL Token's own hand.
  //   - A program receives signer privilege for an account only if that account is a signer in
  //     the message AND appears in the instruction it was invoked with. So a program that was not
  //     handed the maker's key cannot call SPL Token with the maker as authority, whatever it is.
  //
  // The maker's key is also a System-owned account holding SOL, and draining that likewise needs
  // it as a signer, so the one rule covers both.
  //
  // What this deliberately permits: any instruction, from any program, naming the maker's TOKEN
  // ACCOUNTS. A wallet's assertion program reads the maker's balance to check the trade came out
  // as it simulated. So will the next one, from a program nobody has written yet -- and it passes
  // without a release, which is the whole point of stating a property instead of a list.
  //
  // An account from a lookup table cannot be the maker's signing key in the sense that matters: a
  // v0 message can only name signers among its static keys, so a table entry that happens to
  // repeat the key carries no signer privilege and cannot act as the maker.
  const actsAsMaker = (ix) => ix.accounts.some((a) => a === makerKey);

  const first = instructions.find((ix) => ix.programId !== COMPUTE_BUDGET_PROGRAM);
  if (first && first.programId === SYSTEM_PROGRAM && first.data.length && first.data[0] === SYS_ADVANCE_NONCE) {
    return FillCheck.fail(REASONS.DURABLE_NONCE);
  }

  // CHECK 4 -- the blockhash is one the caller recognises.
  //
  // Recency cannot be judged from the bytes, so this is only checked when the caller supplies
  // what it believes is current. A maker desk reads a blockhash every slot anyway; one that does
  // not pass nothing here and relies on the nonce check plus its own expiry.
  const blockhash = message.recentBlockhash;
  if (Array.isArray(recentBlockhashes) && recentBlockhashes.length && !recentBlockhashes.includes(blockhash)) {
    return FillCheck.fail(REASONS.STALE_BLOCKHASH, blockhash);
  }

  // CHECK 5 -- every account in play can actually be named.
  //
  // An index beyond the static keys is resolved from a lookup table, and this file fetches
  // nothing. Where the caller supplied the table's contents the account has a name and the
  // checks above and below apply to it as to any other. Where it did not, the account is a null
  // -- and a null cannot be shown NOT to be one of the maker's.
  //
  // So it is a decline, and that is the honest answer rather than a strict one: the alternative
  // is signing a message while unable to say which accounts it moves. A maker that wants these
  // routes reads the tables (one `getAccountInfo` each, cacheable for as long as the table is
  // not extended) and passes them in. Compute-budget instructions are exempt because they
  // reference no accounts at all.
  //
  // FIRST, before any instruction is interpreted. Run after the transfer checks, this still
  // declined -- but for whatever the unnamed account happened to break, so a message hiding the
  // maker's own token account was reported as having the wrong MINT. Safe either way, and
  // useless to the person reading the reason.
  const unnameable = [];
  for (const [i, ix] of instructions.entries()) {
    // Only where a nameless account can change the answer: an instruction that could act as the
    // maker, and a token instruction, whose accounts are how the two agreed transfers are
    // identified at all. Everywhere else an unnamed account is one this does not need to name --
    // it cannot be the signing key, and naming a maker token account is permitted anyway.
    if (!actsAsMaker(ix) && ix.programId !== TOKEN_PROGRAM && ix.programId !== TOKEN_2022_PROGRAM) continue;
    const blind = message.compiledInstructions[i].accountKeyIndexes
      .filter((n) => resolved[n] === null || resolved[n] === undefined);
    if (blind.length) unnameable.push(`instruction ${i} uses ${blind.length} account(s) this cannot name`);
  }
  if (unnameable.length) {
    return FillCheck.fail(REASONS.UNINSPECTABLE_ACCOUNTS, unnameable.join("; "));
  }

  // CHECK 6 -- exactly one transfer out of the maker, for exactly what was agreed.
  const transfers = [];
  for (const [i, ix] of instructions.entries()) {
    if (ix.programId === TOKEN_2022_PROGRAM) {
      // Not approximated. A transfer fee or a hook means the amount that arrives is not the
      // amount sent, so an exact-amount fill cannot be checked here at all.
      return FillCheck.fail(REASONS.TOKEN_2022, `instruction ${i}`);
    }
    if (ix.programId !== TOKEN_PROGRAM) continue;
    const tag = ix.data.length ? ix.data[0] : -1;

    // An instruction that could hand authority over a maker account to somebody else, or close
    // one, or re-approve a delegate. None of these move money by themselves, which is exactly
    // why they are easy to miss -- and each one would survive this fill and apply to the next.
    if ([IX_APPROVE, IX_APPROVE_CHECKED, IX_REVOKE, IX_SET_AUTHORITY, IX_CLOSE_ACCOUNT].includes(tag)) {
      if (ix.accounts.some((a) => a && makerOwned.has(a))) {
        return FillCheck.fail(REASONS.DELEGATION_CHANGE, `instruction ${i}, token tag ${tag}`);
      }
      continue;
    }

    // A bare `Transfer` names neither mint nor decimals, so "the right amount of the right
    // token" cannot be established from it -- the same account could hold a different mint than
    // the one assumed. Refused when it moves a maker account, rather than read charitably.
    if (tag === IX_TRANSFER) {
      const [source, , authority] = ix.accounts;
      if ((source && makerOwned.has(source)) || (authority && makerOwned.has(authority))) {
        return FillCheck.fail(REASONS.OUTGOING_NOT_CHECKED, `instruction ${i}`);
      }
      // Paying the maker with a bare Transfer is equally unverifiable.
      const destination = ix.accounts[1];
      if (destination && makerOwned.has(destination)) {
        return FillCheck.fail(REASONS.OUTGOING_NOT_CHECKED, `instruction ${i}`);
      }
      continue;
    }

    if (tag !== IX_TRANSFER_CHECKED) continue;
    // TransferChecked: [source, mint, destination, authority, ...signers]
    const [source, mint, destination, authority] = ix.accounts;
    transfers.push({
      index: i, source, mint, destination, authority,
      amount: u64(ix.data, 1),
      decimals: ix.data[9],
    });
  }

  const outgoing = transfers.filter((t) =>
    (t.authority && makerOwned.has(t.authority)) || (t.source && makerOwned.has(t.source)));
  if (!outgoing.length) return FillCheck.fail(REASONS.NO_OUTGOING_TRANSFER);
  // More than one is refused rather than summed. Two transfers that add up to the agreed amount
  // are still two debits, and the second could have a different destination.
  if (outgoing.length > 1) {
    return FillCheck.fail(REASONS.MANY_OUTGOING_TRANSFERS, `instructions ${outgoing.map((t) => t.index).join(", ")}`);
  }
  const out = outgoing[0];
  if (out.mint !== String(expect.payOut.mint)) {
    return FillCheck.fail(REASONS.OUTGOING_WRONG_MINT, `${out.mint} is not ${expect.payOut.mint}`);
  }
  // Exact. Not "at most": a maker that agreed to pay 100 and is asked to pay 99 is being handed
  // a different trade from the one it priced, and the difference is somebody else's profit.
  if (out.amount !== BigInt(expect.payOut.amount)) {
    return FillCheck.fail(REASONS.OUTGOING_WRONG_AMOUNT, `${out.amount} is not ${expect.payOut.amount}`);
  }
  if (out.destination !== String(expect.payOut.destination)) {
    return FillCheck.fail(REASONS.OUTGOING_WRONG_DESTINATION, `${out.destination} is not ${expect.payOut.destination}`);
  }

  // CHECK 7 -- exactly one transfer pays the maker, and it pays enough.
  const incoming = transfers.filter((t) => t.destination && makerOwned.has(t.destination) && t.index !== out.index);
  if (!incoming.length) return FillCheck.fail(REASONS.NO_INCOMING_TRANSFER);
  if (incoming.length > 1) {
    return FillCheck.fail(REASONS.MANY_INCOMING_TRANSFERS, `instructions ${incoming.map((t) => t.index).join(", ")}`);
  }
  const got = incoming[0];
  if (got.mint !== String(expect.receive.mint)) {
    return FillCheck.fail(REASONS.INCOMING_WRONG_MINT, `${got.mint} is not ${expect.receive.mint}`);
  }
  // A minimum, unlike the payout: being paid more than agreed costs the maker nothing.
  if (got.amount < BigInt(expect.receive.amount)) {
    return FillCheck.fail(REASONS.INCOMING_SHORT, `${got.amount} is less than ${expect.receive.amount}`);
  }

  // CHECK 8 -- nothing else can act as the maker.
  //
  // The last and broadest check, and the one that catches what the others were not written for.
  // The two transfers above are accounted for; any OTHER instruction holding the maker's signing
  // key is in a position to spend from the maker's accounts, and it was never agreed to.
  //
  // This replaced "any other instruction naming a maker ACCOUNT", which was the same check one
  // step too wide: it refused a wallet's appended assertion for reading the maker's balance, and
  // it could only be loosened by naming the assertion programs one at a time -- a list that goes
  // stale the next time a wallet ships, with every maker on that wallet going dark at once. See
  // THE RULE above for why reading a maker account grants nothing.
  const accountedFor = new Set([out.index, got.index]);
  for (const [i, ix] of instructions.entries()) {
    if (accountedFor.has(i)) continue;
    if (!actsAsMaker(ix)) continue;
    return FillCheck.fail(
      REASONS.MAKER_AUTHORITY_ELSEWHERE,
      `instruction ${i} (${ix.programId}) is handed the maker's signing key`,
    );
  }

  return FillCheck.pass({
    payOut: { mint: out.mint, amount: out.amount.toString(), destination: out.destination },
    receive: { mint: got.mint, amount: got.amount.toString() },
    instructions: instructions.length,
    lookupTables: lookups.length,
  });
}

/** Account names by index: the static keys, then the lookup tables' contents.
 *
 *  Nothing is fetched here -- this file makes no network calls. `tables` is whatever the caller
 *  read for itself, as `{ tableAddress: [addresses...] }`. A slot this cannot name is left null,
 *  and a null that an instruction actually uses is a decline, not an assumption.
 *
 *  The index order is the one the runtime uses: every table's writable entries, in table order,
 *  then every table's readonly entries. Getting that order wrong would name the right accounts
 *  in the wrong places, which is worse than not naming them. */
function resolveNames(message, statics, tables) {
  const names = statics.slice();
  const lookups = message.addressTableLookups || [];
  const contents = tables || {};
  const lookUp = (table, index) => {
    const list = contents[table];
    if (!Array.isArray(list)) return null;
    const got = list[index];
    return got === undefined || got === null ? null : String(got);
  };
  for (const l of lookups) {
    const table = l.accountKey.toBase58 ? l.accountKey.toBase58() : String(l.accountKey);
    for (const i of l.writableIndexes) names.push(lookUp(table, i));
  }
  for (const l of lookups) {
    const table = l.accountKey.toBase58 ? l.accountKey.toBase58() : String(l.accountKey);
    for (const i of l.readonlyIndexes) names.push(lookUp(table, i));
  }
  return names;
}

module.exports = {
  checkFill, FillCheck, REASONS,
  TOKEN_PROGRAM, TOKEN_2022_PROGRAM, SYSTEM_PROGRAM, COMPUTE_BUDGET_PROGRAM, ASSOCIATED_TOKEN_PROGRAM,
  IX_TRANSFER, IX_TRANSFER_CHECKED, SYS_ADVANCE_NONCE,
};
