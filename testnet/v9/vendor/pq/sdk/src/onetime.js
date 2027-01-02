// Keys of an order and of a payer (docs/pq-payments-v3-design.md §4): a hash-based key and an ECDSA key together. Both
// signatures are checked, so a forger must break both kinds.
//
// The hash-based part is a small XMSS-like tree over Keccak-256: 16 Winternitz keys (w = 16), each good for ONE
// message, under one root. A payer signs more than once (a proof for an accountant, a refund request), so a single
// one-time key is not enough. Every hash is tweaked with the key's public seed and its place, so no two places share
// a hash input.
//
// The number of the next unused leaf must be kept by the caller, and written down BEFORE the signature is given
// away. If a leaf signs two messages (a lost counter), the hash-based part can be forged from them and only ECDSA
// protects that key; the money in the notes does not depend on these keys at all.
//
// Not reviewed, not audited, local dev chain only. A home-made composition of known parts: an outside reviewer must
// look at it, or it is replaced by a standard scheme (SLH-DSA, XMSS as in RFC 8391) before anything of value.
import { bytes, concat, hex, wordAddress } from './abi.js';

const N = 32, W = 16, LEN1 = 64, LEN2 = 3, LEN = LEN1 + LEN2;
export const HEIGHT = 4, SIGNATURES = 1 << HEIGHT;
export const HASH_SIG_BYTES = 1 + 32 + 32 * LEN + 32 * HEIGHT;   // leaf, public seed, chains, path
export const SIG_BYTES = HASH_SIG_BYTES + 65;
const te = new TextEncoder();
const need = (ok, what) => { if (!ok) throw new Error(what); };
const T = { SECRET: 1, CHAIN: 2, LEAF: 3, NODE: 4, MESSAGE: 5, KEY: 6 };

/** keccak256(kind, leaf, chain, step, seed, data...): 4 bytes of place, then the seed. */
const h = (prover, kind, a, b, c, seed, ...data) => prover.keccak(concat(Uint8Array.of(kind, a, b, c), seed, ...data));
/** 64 digits of the digest and 3 of the checksum: raising any digit lowers the checksum. */
function digits(d) {
  const out = []; for (const x of d) out.push(x >> 4, x & 15);
  const sum = out.reduce((s, x) => s + W - 1 - x, 0);
  return [...out, (sum >> 8) & 15, (sum >> 4) & 15, sum & 15];
}
const chain = (prover, seed, leaf, i, from, to, x) => { for (let s = from; s < to; s++) x = h(prover, T.CHAIN, leaf, i, s, seed, x); return x; };
const secret = (prover, sk, leaf, i) => h(prover, T.SECRET, leaf, i, 0, sk);
const leafOf = (prover, seed, leaf, ends) => h(prover, T.LEAF, leaf, 0, 0, seed, ...ends);
const node = (prover, seed, level, index, l, r) => h(prover, T.NODE, level, index, 0, seed, l, r);

/** The 32 bytes that name the pair: what an order carries and a payment publishes as payerKey. */
export const keyHash = (prover, seed, root, address) => h(prover, T.KEY, 0, 0, 0, seed, root, wordAddress(address));
const messageOf = (prover, seed, root, leaf, text) => h(prover, T.MESSAGE, leaf, 0, 0, seed, root, te.encode(text));
/** What ECDSA signs: the text, bound to this key. */
const ecdsaDigest = (prover, key, text) => prover.keccak(concat(te.encode('latheon.sig.v3'), key, te.encode(text)));

/**
 * `secretKey`: 32 bytes, only for this key (derived from a master key and the order). `ecdsa`: { address,
 * sign(digest) -> 65 bytes }, a key of its own as well. Returns { key, sign(text, leaf) }.
 */
export function oneTimeKey(prover, secretKey, ecdsa) {
  const sk = bytes(secretKey); need(sk.length === N, 'the secret key is 32 bytes');
  const seed = h(prover, T.SECRET, 255, 255, 255, sk);   // public; tells nothing about sk
  const leaves = Array.from({ length: SIGNATURES }, (_, l) => leafOf(prover, seed, l, Array.from({ length: LEN }, (_, i) => chain(prover, seed, l, i, 0, W - 1, secret(prover, sk, l, i)))));
  const levels = [leaves];
  while (levels.at(-1).length > 1) { const a = levels.at(-1), lv = levels.length; levels.push(Array.from({ length: a.length / 2 }, (_, i) => node(prover, seed, lv, i, a[2 * i], a[2 * i + 1]))); }
  const root = levels.at(-1)[0], key = keyHash(prover, seed, root, ecdsa.address);
  return {
    key, root,
    async sign(text, leaf) {
      need(Number.isInteger(leaf) && leaf >= 0 && leaf < SIGNATURES, 'this key has no signatures left');
      const m = digits(messageOf(prover, seed, root, leaf, text));
      const chains = m.map((d, i) => chain(prover, seed, leaf, i, 0, d, secret(prover, sk, leaf, i)));
      const path = Array.from({ length: HEIGHT }, (_, lv) => levels[lv][(leaf >> lv) ^ 1]);
      const e = bytes(await ecdsa.sign(ecdsaDigest(prover, key, text))); need(e.length === 65, 'an ECDSA signature is 65 bytes');
      return concat(Uint8Array.of(leaf), seed, ...chains, ...path, e);
    },
  };
}

/** The root a signature leads to, for any text; the right one only for the text that was signed. */
function rootFrom(prover, sig, root, text) {
  const leaf = sig[0], seed = sig.slice(1, 33), at = (i) => sig.slice(33 + 32 * i, 65 + 32 * i);
  const m = digits(messageOf(prover, seed, root, leaf, text));
  let x = leafOf(prover, seed, leaf, m.map((d, i) => chain(prover, seed, leaf, i, d, W - 1, at(i))));
  for (let lv = 0, i = leaf; lv < HEIGHT; lv++, i >>= 1) { const s = at(LEN + lv); x = node(prover, seed, lv + 1, i >> 1, ...(i & 1 ? [s, x] : [x, s])); }
  return x;
}
/**
 * Checks both signatures of `text` against `key` (32 bytes). `root` is sent along with the signature: it is part of the
 * key's hash, so a wrong one is refused. `recover(digest, sig65)` returns the signer's address.
 */
export function verify(prover, { key, root, text, signature, recover }) {
  try {
    const sig = bytes(signature), r = bytes(root), k = bytes(key);
    if (sig.length !== SIG_BYTES || r.length !== 32 || k.length !== 32 || sig[0] >= SIGNATURES) return false;
    const address = recover(ecdsaDigest(prover, k, text), sig.slice(HASH_SIG_BYTES));
    return hex(keyHash(prover, sig.slice(1, 33), r, address)) === hex(k) && hex(rootFrom(prover, sig, r, text)) === hex(r);
  } catch { return false; }
}
