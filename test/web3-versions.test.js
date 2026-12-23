// The checker runs against the web3.js this bot loads; the tests elsewhere build their fixtures with
// version 1, which many other bots still use. Two major versions apart, and the whole validator
// rests on the message shape being the same in both: `version`, `staticAccountKeys`,
// `compiledInstructions` and `addressTableLookups`. If a future bump changes any of those, the
// validator would start passing or failing differently in production than in its own tests --
// which is the one place a silent difference would be worst.
const { expect } = require("chai");
const current = require("@solana/web3.js");
const v1 = require("web3-v1");
const { checkFill, REASONS, TOKEN_PROGRAM } = require("../src/validate");
const { verifySignature } = require("./support/venue");
const { loadSigningKey } = require("../src/keys");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const key = (seed) => {
  const b = Buffer.alloc(32, 0);
  Buffer.from(seed).copy(b);
  return new v1.PublicKey(b);
};
const MAKER = key("v-maker"), MAKER_A = key("v-maker-a"), MAKER_B = key("v-maker-b");
const USER = key("v-user"), USER_A = key("v-user-a"), USER_B = key("v-user-b");
const MINT_A = key("v-mint-a"), MINT_B = key("v-mint-b");

function tc({ source, mint, destination, authority, amount }) {
  const data = Buffer.alloc(10);
  data[0] = 12;
  data.writeBigUInt64LE(BigInt(amount), 1);
  data[9] = 6;
  return new v1.TransactionInstruction({
    programId: new v1.PublicKey(TOKEN_PROGRAM),
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data,
  });
}

const base64Of = (instructions) => Buffer.from(new v1.VersionedTransaction(
  v1.MessageV0.compile({ payerKey: USER, instructions, recentBlockhash: "11111111111111111111111111111112" }),
).serialize()).toString("base64");

const AGREED = {
  makerKey: MAKER.toBase58(),
  makerAccounts: [MAKER_A.toBase58(), MAKER_B.toBase58()],
  payOut: { mint: MINT_A.toBase58(), amount: "1000000", destination: USER_A.toBase58(), source: MAKER_A.toBase58() },
  receive: { mint: MINT_B.toBase58(), amount: "1600000" },
};
const honest = () => base64Of([
  tc({ source: MAKER_A, mint: MINT_A, destination: USER_A, authority: MAKER, amount: "1000000" }),
  tc({ source: USER_B, mint: MINT_B, destination: MAKER_B, authority: USER, amount: "1600000" }),
]);
const redirected = () => base64Of([
  tc({ source: MAKER_A, mint: MINT_A, destination: key("v-thief"), authority: MAKER, amount: "1000000" }),
  tc({ source: USER_B, mint: MINT_B, destination: MAKER_B, authority: USER, amount: "1600000" }),
]);

describe("the checker reaching the same verdict on both web3.js versions", () => {
  it("is actually testing two different major versions", () => {
    const sv = require("@solana/web3.js/package.json").version;
    const pv = require("web3-v1/package.json").version;
    expect(sv.split(".")[0], `${sv} and ${pv}`).to.not.equal(pv.split(".")[0]);
  });

  it("exposes the same message shape in both", () => {
    for (const [name, w3] of [["v3", current], ["v1", v1]]) {
      const m = w3.VersionedTransaction.deserialize(Buffer.from(honest(), "base64")).message;
      expect(m.version, name).to.equal(0);
      expect(Array.isArray(m.staticAccountKeys), `${name} staticAccountKeys`).to.equal(true);
      expect(Array.isArray(m.compiledInstructions), `${name} compiledInstructions`).to.equal(true);
      expect(Array.isArray(m.addressTableLookups), `${name} addressTableLookups`).to.equal(true);
      expect(typeof m.recentBlockhash, `${name} recentBlockhash`).to.equal("string");
    }
  });

  it("passes the honest trade under both", () => {
    for (const [name, web3] of [["v3", current], ["v1", v1]]) {
      const out = checkFill(honest(), AGREED, { web3 });
      expect(out.ok, `${name}: ${out.reason || ""}`).to.equal(true);
    }
  });

  it("declines a redirected payout under both, for the same reason", () => {
    const reasons = [current, v1].map((web3) => checkFill(redirected(), AGREED, { web3 }).reason);
    expect(reasons[0]).to.equal(REASONS.OUTGOING_WRONG_DESTINATION);
    expect(reasons[0], "the same verdict either way").to.equal(reasons[1]);
  });
});

describe("the key the desk signs with", () => {
  const withKeyFile = (fn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-key-"));
    const file = path.join(dir, "key.json");
    try {
      return fn(file, dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  it("derives the address from the secret bytes, matching the keypair it came from", () => {
    withKeyFile((file) => {
      const kp = v1.Keypair.generate();
      fs.writeFileSync(file, JSON.stringify([...kp.secretKey]));
      expect(loadSigningKey(file).address).to.equal(kp.publicKey.toBase58());
    });
  });

  it("signs a challenge the way the venue verifies it", () => {
    withKeyFile((file) => {
      const kp = v1.Keypair.generate();
      fs.writeFileSync(file, JSON.stringify([...kp.secretKey]));
      const signed = loadSigningKey(file).signChallenge("venue-challenge-1");
      expect(verifySignature(kp.publicKey.toBase58(), "venue-challenge-1", signed)).to.equal(true);
      expect(
        verifySignature(kp.publicKey.toBase58(), "a-different-challenge", signed),
        "and only that challenge",
      ).to.equal(false);
    });
  });

  it("signs the message of a transaction, not the transaction", async () => {
    await withKeyFile(async (file) => {
      const kp = v1.Keypair.generate();
      fs.writeFileSync(file, JSON.stringify([...kp.secretKey]));
      const k = loadSigningKey(file);
      const b64 = honest();
      const signature = await k.sign(b64);
      const message = v1.VersionedTransaction.deserialize(Buffer.from(b64, "base64")).message.serialize();
      const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), kp.publicKey.toBuffer()]);
      expect(crypto.verify(null, message, { key: spki, format: "der", type: "spki" },
        Buffer.from(signature, "base64")), "verifies against the message bytes").to.equal(true);
    });
  });

  it("refuses a file that does not hold a 64-byte secret key", () => {
    withKeyFile((file) => {
      fs.writeFileSync(file, JSON.stringify([1, 2, 3]));
      expect(() => loadSigningKey(file)).to.throw(/64-byte/);
    });
  });
});
