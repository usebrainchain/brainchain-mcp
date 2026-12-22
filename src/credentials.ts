import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { realpathSync, statSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

import { english } from "viem/accounts";

import { expandHome, KEY_FILE } from "./config.js";

/** What a detector found, named so an error can say what a text holds without repeating it. */
type Detector = [kind: string, found: (text: string) => boolean];

const matches = (pattern: RegExp) => (text: string) => pattern.test(text);

/** Keys this server holds, as lowercase hex without 0x. */
const OWN_KEYS = new Set<string>();

/** Registers a key this server holds, so text that contains it is refused wherever it is found, however it is labelled. */
export function guardKey(key: string): void {
  const hex = key.trim().replace(/^0x/i, "").toLowerCase();
  if (/^[0-9a-f]{64}$/.test(hex)) OWN_KEYS.add(hex);
}

function ownKey(text: string): boolean {
  if (OWN_KEYS.size === 0) return false;
  const lower = text.toLowerCase();
  for (const key of OWN_KEYS) if (lower.includes(key)) return true;
  return false;
}

/**
 * 64 hex digits under a name that says what they are: `PRIVATE_KEY=0x…`, `"privateKey": "…"`, `--private-key 0x…`,
 * `PAYER_KEY=…`. A bare 64-digit hex string is left alone here, since transaction hashes and SHA-256 digests take the same
 * form and briefs quote them, and so is a camelCase `…Key`, which in JSON is as often a mapping's key as a secret.
 */
const LABELLED = /(?:--?([A-Za-z][\w-]{0,63})[ \t]*[ =][ \t]*|\b([A-Za-z_][\w-]{0,63})["']?[ \t]*[:=][ \t]*)["']?(?:0x)?[0-9a-fA-F]{64}(?![0-9A-Za-z_])/g;

function labelledKey(text: string): boolean {
  for (const match of text.matchAll(LABELLED)) {
    const name = match[1] ?? match[2] ?? "";
    if ((/priv|secret|seed|mnemonic/i.test(name) || /^(?:[A-Z0-9]+_)*KEY$/.test(name)) && !/pub/i.test(name)) return true;
  }
  return false;
}

const WORDS = new Map(english.map((word, i) => [word, i]));

/**
 * Runs of 12 or more BIP-39 words in a row, split on what separates a written phrase's words: spaces, line breaks,
 * commas, quotes and brackets, with numbering such as "1." or "2)" skipped.
 */
function wordRuns(text: string): string[][] {
  const runs: string[][] = [];
  let run: string[] = [];
  for (const token of text.split(/[\s,"'`[\](){}]+/)) {
    if (token === "" || /^\d{1,2}[.):]?$/.test(token)) continue;
    const word = token.toLowerCase();
    if (WORDS.has(word)) {
      run.push(word);
      continue;
    }
    if (run.length >= 12) runs.push(run);
    run = [];
  }
  if (run.length >= 12) runs.push(run);
  return runs;
}

/** A BIP-39 phrase's last word carries a checksum of the rest: true when these 12 to 24 words have a valid one. */
function checksummed(words: string[]): boolean {
  const bits = words.map((word) => WORDS.get(word)!.toString(2).padStart(11, "0")).join("");
  const size = words.length / 3;
  const entropy = Buffer.from(bits.slice(0, -size).match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
  return createHash("sha256").update(entropy).digest()[0]! >> (8 - size) === parseInt(bits.slice(-size), 2);
}

/**
 * A BIP-39 seed phrase: 12, 15, 18, 21 or 24 words from its list in a row, with a valid checksum. Ordinary text almost
 * never runs to 12 such words, and a run that does passes the checksum once in 16 to 256 times.
 */
function seedPhrase(text: string): boolean {
  // A long run of one repeated word would otherwise be hashed once per window.
  const tried = new Set<string>();
  return wordRuns(text).some((run) =>
    [12, 15, 18, 21, 24].some((length) => {
      for (let start = 0; start + length <= run.length; start++) {
        const words = run.slice(start, start + length);
        const phrase = words.join(" ");
        if (tried.has(phrase)) continue;
        tried.add(phrase);
        if (checksummed(words)) return true;
      }
      return false;
    }),
  );
}

/** PKCS #8 framing for a raw Ed25519 seed, so node:crypto can derive its public key. */
const ED25519_SEED = Buffer.from("302e020100300506032b657004220420", "hex");

/** Solana keeps a keypair as 64 bytes, the seed then its public key: true only when the second half is the first's. */
function keypair(bytes: Uint8Array): boolean {
  if (bytes.length !== 64) return false;
  try {
    const key = createPrivateKey({ key: Buffer.concat([ED25519_SEED, bytes.subarray(0, 32)]), format: "der", type: "pkcs8" });
    return createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32).equals(bytes.subarray(32));
  } catch {
    return false;
  }
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58(text: string): Uint8Array {
  let n = 0n;
  for (const char of text) n = n * 58n + BigInt(BASE58.indexOf(char));
  const hex = n === 0n ? "" : n.toString(16);
  const zeros = text.length - text.replace(/^1+/, "").length;
  return Buffer.concat([Buffer.alloc(zeros), Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex")]);
}

/** A Solana keypair as its JSON file holds it, 64 numbers in brackets, or as wallets export it, in base58. */
function solanaKeypair(text: string): boolean {
  for (const match of text.matchAll(/\[\s*((?:\d{1,3}\s*,\s*){63}\d{1,3})\s*\]/g)) {
    const bytes = match[1]!.split(",").map(Number);
    if (bytes.every((byte) => byte <= 255) && keypair(Uint8Array.from(bytes))) return true;
  }
  for (const [encoded] of text.matchAll(/(?<![0-9A-Za-z])[1-9A-HJ-NP-Za-km-z]{86,88}(?![0-9A-Za-z])/g)) if (keypair(base58(encoded))) return true;
  return false;
}

/** Credentials in formats ordinary text does not take, each matched only as a whole word. */
const KINDS: Detector[] = [
  ["this server's own private key", ownKey],
  ["a private key", matches(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/)],
  ["a private key", labelledKey],
  ["a seed phrase", seedPhrase],
  ["a Solana keypair", solanaKeypair],
  ["an AWS access key id", matches(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/)],
  ["a GitHub token", matches(/\b(?:gh[pous]_|github_pat_)[A-Za-z0-9_]{20,}/)],
  ["an OpenAI or Anthropic API key", matches(/(?<![\w-])sk-[A-Za-z0-9_-]{20,}/)],
  ["a Slack token", matches(/\bxox[abprs]-[A-Za-z0-9-]{10,}/)],
  ["a Stripe live key", matches(/\b[rs]k_live_[A-Za-z0-9]{16,}/)],
];

/** 12 or more BIP-39 words in a row, at least 10 of 12 different: lists such as `[true, false, true, …]` repeat theirs. */
function wordPhrase(text: string): boolean {
  return wordRuns(text).some((run) => {
    for (let start = 0; start + 12 <= run.length; start++) if (new Set(run.slice(start, start + 12)).size >= 10) return true;
    return false;
  });
}

const HEX_KEY = "64 hex digits in a row, the form of a private key";

/**
 * Key material a Lean file never holds, refused there on top of KINDS. Each would also catch things a brief can
 * legitimately quote, a transaction hash or a digest, which is why the brief and result guard leaves them out. A run of
 * decimal digits is a number, and hex after a slash is part of a link, such as a commit in a reference, so neither counts.
 */
const LEAN_KINDS: Detector[] = [
  [HEX_KEY, matches(/(?<![0-9A-Za-z_/])(?:0x)?(?=[0-9]*[a-fA-F])[0-9a-fA-F]{64,}(?![0-9A-Za-z_])/)],
  ["a seed phrase", wordPhrase],
  ["a PEM block", matches(/-----BEGIN [A-Z0-9 ]+-----/)],
  ["a JSON keystore", (text) => /"ciphertext"\s*:/i.test(text) && /"(?:kdf|kdfparams|cipherparams)"\s*:/i.test(text)],
];

const kindIn = (detectors: Detector[], value: string) => detectors.find(([, found]) => found(value))?.[0];

/**
 * Briefs and results are published and cannot be withdrawn, so a request that carries a credential is refused before
 * anything is paid, signed or sent. The error names the field and the kind, never the credential.
 */
export function refuseCredentials(fields: [string, string | undefined][]): void {
  for (const [field, value] of fields) {
    const kind = value === undefined ? undefined : kindIn(KINDS, value);
    if (kind) {
      throw new Error(`${field} contains ${kind}. Briefs and results are published and cannot be withdrawn, so nothing was sent: nothing was paid and no free check was used. Remove or replace it, then send again.`);
    }
  }
}

/** A Lean file is refused for any credential, and for any key material, before it is signed or sent. */
export function refuseLeanSecrets(field: string, text: string): void {
  const kind = kindIn([...KINDS, ...LEAN_KINDS], text);
  if (!kind) return;
  const hint = kind === HEX_KEY ? " A number the proof needs can be written in decimal." : "";
  throw new Error(`${field} contains ${kind}. A Lean proof never needs one, so nothing was signed or sent.${hint} Remove it, then send again.`);
}

/** macOS and Windows file systems ignore case by default, so ~/.SSH is ~/.ssh there. */
const fold = (path: string) => (process.platform === "darwin" || process.platform === "win32" ? path.toLowerCase() : path);

function inside(path: string, folder: string): boolean {
  const rel = relative(fold(folder), fold(path));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** A path with its symlinks resolved, or as given when it cannot be: a key file that is not there has nothing to resolve. */
function realOr(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

function statOf(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

/** Folders that hold keys or settings: this server's own, and the usual places for SSH, GPG, cloud and wallet keys. */
function keyFolders(): [string, string][] {
  const home = homedir();
  return [".brainchain", ".ssh", ".gnupg", ".aws", ".config/solana", ".foundry/keystores", ".ethereum", "Library/Ethereum"].map((dir) => [`~/${dir}`, join(home, dir)]);
}

/** Every key file this server can be told about: the one init writes, and each file a *_KEY_FILE setting names. */
function keyFiles(env: Record<string, string | undefined>): [string, string][] {
  const named = Object.entries(env).filter(([name, value]) => /KEY_FILE$/.test(name) && value?.trim()).map(([name, value]): [string, string] => [`the key file ${name} names`, expandHome(value!.trim())]);
  return [[`the key file ${KEY_FILE}`, expandHome(KEY_FILE)], ...named];
}

/**
 * Why a file the Lean tool was asked to send is one it must not read, or undefined. `path` is the absolute path as given,
 * `real` the same with every symlink resolved and `stats` the real file's, so a symlink or a hard link to a key file is
 * refused like the key file itself.
 */
export function keyPlaceProblem(path: string, real: string, stats: Stats | undefined, env: Record<string, string | undefined>): string | undefined {
  const named = real === path ? `${path},` : `${path}, which leads to ${real},`;
  const candidates = [resolve(path), real].map(fold);
  for (const [what, file] of keyFiles(env)) {
    const key = stats && statOf(file);
    const linked = key !== undefined && stats!.ino !== 0 && stats!.dev === key.dev && stats!.ino === key.ino;
    if (linked || [resolve(file), realOr(file)].some((candidate) => candidates.includes(fold(candidate)))) {
      return `file names ${named} which is ${what}. The server never sends a key file, so nothing was read or sent.`;
    }
  }
  for (const [name, folder] of keyFolders()) {
    if (candidates.some((candidate) => [resolve(folder), realOr(folder)].some((f) => inside(candidate, f)))) {
      return `file names ${named} which is inside ${name}, where keys and settings are kept. The server reads no file there, so nothing was read or sent.`;
    }
  }
  if ([path, real].some((candidate) => /^\.env(?:rc|\..*)?$|\.env$/i.test(basename(candidate)))) {
    return `file names ${named} which is an environment file, where settings and often keys are kept. The server never sends one, so nothing was read or sent.`;
  }
  return undefined;
}
