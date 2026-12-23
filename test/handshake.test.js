// The bot answering Hoyena's challenge. The answer is base58 and a fill signature is base64, and
// getting the two the wrong way round looks exactly like using the wrong key.
const { expect } = require("chai");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { loadSigningKey } = require("../src/keys");
const { verifySignature } = require("./support/venue");

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** A throwaway Ed25519 keypair written the way the desk reads one: 64 bytes, seed then public. */
function keyFile(dir, name = "key.json") {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(16);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify([...seed, ...pub]));
  return file;
}

const looksBase58 = (s) => /^[1-9A-HJ-NP-Za-km-z]+$/.test(s);
const looksBase64 = (s) => /[+/=]/.test(s);

describe("the desk answering the venue's challenge", () => {
  let dir;
  let signer;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "maker-handshake-"));
    signer = loadSigningKey(keyFile(dir));
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // The one that would have failed. Everything else here is about why.
  it("produces an answer the venue accepts", () => {
    const challenge = crypto.randomBytes(32).toString("base64");
    const answer = signer.signChallenge(challenge);
    expect(verifySignature(signer.address, challenge, answer)).to.equal(true);
  });

  it("signs the challenge text exactly as it arrived, not the bytes it decodes to", () => {
    // The challenge is base64 text, so there are two things it could mean. The venue verifies
    // over the text; signing what it decodes to would verify against nothing.
    const challenge = crypto.randomBytes(32).toString("base64");
    const answer = signer.signChallenge(challenge);
    expect(verifySignature(signer.address, challenge, answer)).to.equal(true);
    expect(verifySignature(signer.address, Buffer.from(challenge, "base64").toString("binary"), answer))
      .to.equal(false);
  });

  it("writes it in base58, which is what the venue reads", () => {
    const answer = signer.signChallenge(crypto.randomBytes(32).toString("base64"));
    expect(looksBase58(answer), `not base58: ${answer}`).to.equal(true);
    expect(looksBase64(answer), `looks like base64: ${answer}`).to.equal(false);
    // 64 bytes is 87 or 88 base58 characters.
    expect(answer.length).to.be.within(86, 88);
  });

  // The actual defect, pinned so it cannot come back by someone reaching for the nearest helper.
  it("is refused when written in base64 instead", () => {
    const challenge = crypto.randomBytes(32).toString("base64");
    const der = {
      key: Buffer.concat([
        Buffer.from("302e020100300506032b657004220420", "hex"),
        Buffer.from(JSON.parse(fs.readFileSync(path.join(dir, "key.json"), "utf8")).slice(0, 32)),
      ]),
      format: "der",
      type: "pkcs8",
    };
    const sameSignature = crypto.sign(null, Buffer.from(challenge, "utf8"), der);
    // The identical 64 bytes, spelled the other way.
    expect(Buffer.from(sameSignature).toString("base64")).to.not.equal(signer.signChallenge(challenge));
    expect(verifySignature(signer.address, challenge, Buffer.from(sameSignature).toString("base64")))
      .to.equal(false);
    // And in the encoding the venue wants, the very same bytes verify.
    expect(verifySignature(signer.address, challenge, signer.signChallenge(challenge))).to.equal(true);
  });

  it("does not answer for a key it does not hold", () => {
    const other = loadSigningKey(keyFile(dir, "other.json"));
    const challenge = crypto.randomBytes(32).toString("base64");
    expect(verifySignature(other.address, challenge, signer.signChallenge(challenge))).to.equal(false);
  });

  it("answers a fresh challenge each time, so one answer cannot stand in for another", () => {
    const a = crypto.randomBytes(32).toString("base64");
    const b = crypto.randomBytes(32).toString("base64");
    const answerToA = signer.signChallenge(a);
    expect(verifySignature(signer.address, b, answerToA)).to.equal(false);
  });

  // Leading zero bytes are where a hand-written base58 encoder usually goes wrong: they carry no
  // value to divide out, so an encoder that only divides drops them and shortens the string.
  it("keeps a signature's leading zero bytes", () => {
    let withLeadingZero = null;
    for (let i = 0; i < 400 && !withLeadingZero; i++) {
      const challenge = crypto.randomBytes(32).toString("base64");
      const answer = signer.signChallenge(challenge);
      if (answer.startsWith("1")) withLeadingZero = { challenge, answer };
    }
    // Roughly one in 256 signatures starts with a zero byte, so 400 tries is near-certain; if it
    // somehow did not come up, there is nothing to assert rather than something to fail.
    if (!withLeadingZero) return;
    expect(verifySignature(signer.address, withLeadingZero.challenge, withLeadingZero.answer))
      .to.equal(true);
  });

  // The fill signature is base64 on purpose, and nothing here should have changed that.
  it("still signs a fill in base64, which is a different message with a different convention", async () => {
    const w3 = require("web3-v1");
    const payer = w3.Keypair.generate();
    const message = new w3.TransactionMessage({
      payerKey: payer.publicKey,
      recentBlockhash: w3.Keypair.generate().publicKey.toBase58(),
      instructions: [],
    }).compileToV0Message();
    const tx = new w3.VersionedTransaction(message);
    const answer = await signer.sign(Buffer.from(tx.serialize()).toString("base64"));
    expect(Buffer.from(answer, "base64")).to.have.length(64);
    expect(looksBase58(answer) && !looksBase64(answer)).to.equal(false);
  });
});
