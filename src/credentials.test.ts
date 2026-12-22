import { createHash, generateKeyPairSync } from "node:crypto";

import { english, generateMnemonic, generatePrivateKey } from "viem/accounts";
import { describe, expect, it } from "vitest";

import { guardKey, refuseLeanSecrets } from "./credentials.js";
import { callTool, checkBrief, checkGrade, GRADE_NAME, POST_TASK_NAME, type Desk } from "./tools.js";

// Joined at run time so no scanner reads these fixtures as live credentials.
const word = (...parts: string[]) => parts.join("");
const CREDENTIALS: [string, string][] = [
  ["a private key", word("-----BEGIN ", "RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----")],
  ["a private key", word("-----BEGIN ", "PRIVATE KEY-----")],
  ["an AWS access key id", word("AKIA", "IOSFODNN7EXAMPLE")],
  ["an AWS access key id", word("ASIA", "Y34FZKBOKMUTVV7A")],
  ["a GitHub token", word("ghp", "_", "a".repeat(36))],
  ["a GitHub token", word("github", "_pat_", "11AAAAAAA0", "b".repeat(30))],
  ["an OpenAI or Anthropic API key", word("sk-", "proj-", "Ab1_".repeat(10))],
  ["an OpenAI or Anthropic API key", word("sk-", "ant-api03-", "c".repeat(40))],
  ["a Slack token", word("xox", "b-", "1234567890-abcdef")],
  ["a Stripe live key", word("sk", "_live_", "d".repeat(24))],
  ["a Stripe live key", word("rk", "_live_", "e".repeat(24))],
];
const NEAR_MISSES = [
  "-----BEGIN PUBLIC KEY-----",
  "-----BEGIN CERTIFICATE-----",
  "AWS access key ids start with AKIA and run to 20 characters.",
  word("AKIA", "SHORT"),
  word("X", "AKIA", "IOSFODNN7EXAMPLE"),
  "Store it in a ghp_ token, never in the brief.",
  word("ghp", "_short"),
  "pip install scikit-learn, imported as sklearn; see sk-learn.",
  "a risk-free-and-fully-documented-migration-plan",
  word("xox", "b-short"),
  word("sk", "_test_", "4eC39HqLyjWDarjtT1zdp7dc"),
  word("sk", "_live_", "short"),
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
];
const refusal = (field: string, kind: string) =>
  `${field} contains ${kind}. Briefs and results are published and cannot be withdrawn, so nothing was sent: nothing was paid and no free check was used. Remove or replace it, then send again.`;

describe("a request that carries a credential", () => {
  it("is refused in the brief and in the result, naming the field and the kind but not the credential", () => {
    for (const [kind, credential] of CREDENTIALS) {
      for (const field of ["brief", "result"] as const) {
        const request = { brief: "Summarise the config.", result: "Done.", [field]: `The config:\n${credential}\nThat is all.` };
        expect(() => checkGrade(request)).toThrow(refusal(field, kind));
        try {
          checkGrade(request);
        } catch (error) {
          expect((error as Error).message).not.toContain(credential);
        }
      }
    }
  });

  it("is refused in a task's title, brief or levels, and in a grade's title or levels", () => {
    const key = word("AKIA", "IOSFODNN7EXAMPLE");
    const task = { title: "Rotate keys", brief: "Rotate the keys.", levels: ["All rotated", "Some missed"] };
    expect(() => checkBrief({ ...task, title: `Rotate ${key}` })).toThrow(refusal("title", "an AWS access key id"));
    expect(() => checkBrief({ ...task, brief: `Rotate ${key}.` })).toThrow(refusal("brief", "an AWS access key id"));
    expect(() => checkBrief({ ...task, levels: ["All rotated", `Kept ${key}`] })).toThrow(refusal("levels[1]", "an AWS access key id"));
    expect(() => checkGrade({ brief: "b", result: "r", title: key })).toThrow(refusal("title", "an AWS access key id"));
    expect(() => checkGrade({ brief: "b", result: "r", levels: [key, "Wrong"] })).toThrow(refusal("levels[0]", "an AWS access key id"));
  });

  it("passes when the text only resembles one", () => {
    for (const text of NEAR_MISSES) expect(checkGrade({ brief: text, result: text }).result).toBe(text);
  });

  it("is refused before the desk is asked to pay, for a grade and for a task", async () => {
    const paid: string[] = [];
    const desk = {
      grade: async () => paid.push("grade"),
      post: async () => paid.push("task"),
    } as unknown as Desk;
    const key = word("sk-", "proj-", "Ab1_".repeat(10));
    const grade = await callTool(desk, GRADE_NAME, { brief: `Use ${key}.`, result: "Done." });
    const task = await callTool(desk, POST_TASK_NAME, { title: "Use the key", brief: `Use ${key}.`, levels: ["Used", "Not used"] });
    for (const result of [grade, task]) {
      expect(result.isError).toBe(true);
      expect((result.content as { text: string }[])[0]!.text).toContain("Briefs and results are published and cannot be withdrawn");
    }
    expect(paid).toEqual([]);
  });
});

const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");

/** A Solana keypair as its JSON file holds it: the 32-byte seed, then its public key. */
function solanaKeypair(): number[] {
  const { d, x } = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  return [...Buffer.from(d!, "base64url"), ...Buffer.from(x!, "base64url")];
}

/** The same words with the last bit of the last one flipped: that bit is checksum, so the checksum fails. */
function badChecksum(phrase: string): string {
  const words = phrase.split(" ");
  return [...words.slice(0, -1), english[english.indexOf(words.at(-1)!) ^ 1]].join(" ");
}

const LEAN = (url: string) => `import Mathlib

/-!
# Two even numbers

*Reference:* [the formalisation](${url}/Solution.lean)
-/

namespace Erdos1

/-- The sum of two even numbers is even. -/
theorem even_add_even {m n : ℕ} (hm : Even m) (hn : Even n) : Even (m + n) := by
  obtain ⟨a, rfl⟩ := hm
  obtain ⟨b, rfl⟩ := hn
  exact ⟨a + b, by ring⟩

example : (560368321454261339256859338901915312332769858684945406858043869199456710681989058863306170127006181 : ℤ) > 0 := by
  norm_num

def pattern : List Bool := [true, true, true, true, true, false, true, false, true, false, true, true]

end Erdos1
`;

describe("key material", () => {
  const brief = (text: string) => () => checkGrade({ brief: `Check this:\n${text}\nThanks.`, result: "Done." });

  it("is refused in a brief as a seed phrase with a valid checksum, a labelled key, a Solana keypair or this server's own key", () => {
    for (const phrase of [word("abandon ", "abandon ".repeat(10), "about"), generateMnemonic(english), generateMnemonic(english, 256)]) {
      expect(brief(phrase)).toThrow(refusal("brief", "a seed phrase"));
      expect(brief(phrase.split(" ").map((w, i) => `${i + 1}. ${w}`).join("\n"))).toThrow(refusal("brief", "a seed phrase"));
    }
    const key = generatePrivateKey();
    for (const line of [`PRIVATE_KEY=${key}`, `export PAYER_KEY="${key.slice(2)}"`, `{"privateKey": "${key}"}`, `cast send --private-key ${key} 0xabc`, `deployer_secret: ${key}`]) {
      expect(brief(line)).toThrow(refusal("brief", "a private key"));
    }
    expect(brief(word("-----BEGIN PGP ", "PRIVATE KEY BLOCK-----"))).toThrow(refusal("brief", "a private key"));
    expect(brief(JSON.stringify(solanaKeypair()))).toThrow(refusal("brief", "a Solana keypair"));
    const own = generatePrivateKey();
    expect(brief(own.slice(2))).not.toThrow();
    guardKey(own);
    expect(brief(`the wallet: ${own.slice(2).toUpperCase()}`)).toThrow(refusal("brief", "this server's own private key"));
  });

  it("passes in a brief when it is a hash, an identifier, a public key, a byte list or words that fail the checksum", () => {
    for (const text of [
      `The transfer is 0x${hex("tx")} on Robinhood Chain.`,
      `sha256: ${hex("file")}`,
      `TX_HASH=0x${hex("tx")}`,
      `{"twinKey":"0x${hex("twin")}","id":"a1"}`,
      `publicKey: 0x${hex("pub")}`,
      JSON.stringify(Array.from({ length: 64 }, (_, i) => (i * 37) % 256)),
      badChecksum(generateMnemonic(english)),
      "Pick a word list: apple banana cherry. Rank the able, about, above and absent cases first.",
    ]) {
      expect(brief(text)()).toMatchObject({ brief: `Check this:\n${text}\nThanks.` });
    }
  });

  it("is refused in a Lean file in every form a key takes, saying what it found but not repeating it", () => {
    const key = hex("key");
    const cases: [string, string][] = [
      [`-- ${key}`, "64 hex digits in a row, the form of a private key"],
      [`def k := 0x${key}`, "64 hex digits in a row, the form of a private key"],
      [`-- ${badChecksum(generateMnemonic(english))}`, "a seed phrase"],
      [`-- ${generateMnemonic(english)}`, "a seed phrase"],
      [word("/- -----BEGIN ", "PUBLIC KEY-----\nMCow\n-----END PUBLIC KEY----- -/"), "a PEM block"],
      [`/- {"crypto":{"cipher":"aes-128-ctr","ciphertext":"${hex("c").slice(0, 32)}","kdf":"scrypt"}} -/`, "a JSON keystore"],
      [`-- ${JSON.stringify(solanaKeypair())}`, "a Solana keypair"],
      [`-- ghp_${"a".repeat(36)}`, "a GitHub token"],
    ];
    for (const [text, kind] of cases) {
      const file = `${LEAN("https://github.com/example/proofs/blob/main")}\n${text}\n`;
      expect(() => refuseLeanSecrets("file", file)).toThrow(`file contains ${kind}. A Lean proof never needs one, so nothing was signed or sent.`);
      try {
        refuseLeanSecrets("file", file);
      } catch (error) {
        expect((error as Error).message).not.toContain(key);
      }
    }
    expect(() => refuseLeanSecrets("proof", `-- ${key}`)).toThrow("A number the proof needs can be written in decimal. Remove it, then send again.");
  });

  it("passes in a real Lean proof: a long decimal number, a commit hash in a link and a list of booleans are not keys", () => {
    expect(() => refuseLeanSecrets("file", LEAN(`https://github.com/example/proofs/blob/${hex("commit")}`))).not.toThrow();
  });
});
