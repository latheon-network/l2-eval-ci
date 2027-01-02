// Payments V3 off chain (docs/pq-payments-v3-design.md, pq/pool/src/hybrid_pay.rs): the shop's order, the outputs of a
// payment, the reference the buyer's proofs are made for, and the calldata for the payment contract.
//
// An order fixes the shop's notes for the price; its hash goes into the QR code. The contract never learns the price
// or which outputs are the shop's. The shop signs the order and the payer signs proofs and
// refund requests with the pairs of onetime.js.
//
// Not reviewed, not audited, local dev chain only.
import { bytes, concat, hex, readUint, wordAddress, wordUint } from './abi.js';
import { verify } from './onetime.js';
import { CLAIM_BYTES, MAX_CLAIMS, P_BN254 } from './fast.js';

export const OUT_BYTES = 69;
export const LATER_BYTES = 33;
export const MAX_OUTPUTS = 64;
export const ORDER_FORMAT = 'latheon-order/3';
export const OUTPUT_STATE = { UNKNOWN: 0, DONE: 1, WAITING: 2 };
const D = 9, P = 2130706433;
const te = new TextEncoder();
const sel = (prover, s) => prover.keccak(te.encode(s)).slice(0, 4);
const need = (ok, what) => { if (!ok) throw new Error(what); };
const abiBytes = (b) => concat(wordUint(b.length), b, new Uint8Array((32 - (b.length % 32)) % 32));

/** The fewest notes for a whole amount: pool indexes, largest first. `denominations`: descending, each dividing the one before. */
export function split(amount, denominations) {
  let rest = BigInt(amount); const out = [];
  need(rest > 0n, 'the amount must be above zero');
  denominations.forEach((d, i) => { for (const v = BigInt(d); rest >= v; rest -= v) { out.push(i); need(out.length <= MAX_OUTPUTS, 'too many notes'); } });
  need(rest === 0n, 'the amount is not a multiple of the smallest note');
  return out;
}

/** One output, { pool, classic: bigint, pq: nine numbers }, as the contract reads it. */
export function encodeOutput({ pool, classic, pq }) {
  const c = BigInt(classic);
  need(Number.isInteger(pool) && pool >= 0 && pool < 32, 'unknown pool');
  need(c > 0n && c < P_BN254, 'classic commitment out of range');
  need(Array.isArray(pq) && pq.length === D && pq.every((x) => Number.isInteger(x) && x >= 0 && x < P) && pq.some((x) => x), 'commitment out of range');
  const o = new Uint8Array(OUT_BYTES); o[0] = pool; o.set(wordUint(c), 1);
  pq.forEach((x, i) => new DataView(o.buffer).setUint32(33 + 4 * i, x));
  return o;
}
export function decodeOutput(b) {
  const o = bytes(b); need(o.length === OUT_BYTES, 'an output is 69 bytes');
  const dv = new DataView(o.buffer, o.byteOffset);
  const out = { pool: o[0], classic: readUint(o.slice(1, 33), 0), pq: Array.from({ length: D }, (_, i) => dv.getUint32(33 + 4 * i)) };
  encodeOutput(out); return out;
}
/** What stands for an output that is not shown yet: its pool and its hash. */
export const laterEntry = (prover, o) => concat(o.slice(0, 1), prover.keccak(o));
export const outputsHash = (prover, outputs) => prover.keccak(concat(...outputs.map((o) => laterEntry(prover, o))));
/** 16 bytes: the claims' reference; as paymentRef of the proofs it is followed by 16 zero bytes. */
export function paymentReference(prover, { chainId, contract, outputsHash: h, payerKey }) {
  const tag = new Uint8Array(32); tag.set(te.encode('latheon.pay.v3'));
  return prover.keccak(concat(tag, wordUint(chainId), wordAddress(contract), bytes(h), bytes(payerKey))).slice(0, 16);
}

// ---------------------------------------------------------------- the order

export const MAX_ITEMS = 50, MAX_NAME = 60;
/**
 * The receipt inside an order: { shop, number, items: [[name, how many, price of one]] }. The shop signs it with the order, so
 * the buyer holds a signed receipt. The items must add up to the price. An order without items has none.
 */
export function checkReceipt(r, price) {
  const text = (x, max) => typeof x === 'string' && x.length <= max && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(x), whole = (x, max) => Number.isSafeInteger(x) && x >= 1 && x <= max;
  need(r && text(r.shop, MAX_NAME) && whole(r.number, 2 ** 31) && Array.isArray(r.items) && r.items.length <= MAX_ITEMS, 'the receipt is not readable');
  need(r.items.every((i) => Array.isArray(i) && i.length === 3 && text(i[0], MAX_NAME) && i[0].trim() && whole(i[1], 9999) && whole(i[2], 1e9)), 'the receipt is not readable');
  need(!r.items.length || r.items.reduce((s, i) => s + i[1] * i[2], 0) === Number(price), 'the goods in the receipt do not add up to the price');
  return { shop: r.shop, number: r.number, items: r.items.map((i) => [i[0], i[1], i[2]]) };
}
/** The order's text, always the same for the same content. `outputs`: the shop's encoded outputs; `key`: its key for this order. */
export function encodeOrder({ chainId, contract, price, time, outputs, key, receipt }) {
  return JSON.stringify({ format: ORDER_FORMAT, chainId: String(chainId), contract: contract.toLowerCase(), price: String(price), time: Number(time), key: hex(bytes(key)), outputs: outputs.map(hex), ...(receipt ? { receipt: checkReceipt(receipt, price) } : {}) });
}
export const orderHash = (prover, text) => prover.keccak(te.encode(text));
/** The order with its signature, as it lies at the relayer: { order, root, signature }. `k`: the order's pair; it signs once. */
export const signOrder = async (text, k) => ({ order: text, root: hex(k.root), signature: hex(await k.sign(text, 0)) });
/** Reads a signed order: the checks of readOrder, then both signatures. */
export function readSignedOrder(prover, signed, { recover, ...q }) {
  const o = readOrder(prover, signed.order, q);
  need(verify(prover, { key: o.key, root: signed.root, text: signed.order, signature: signed.signature, recover }), 'the shop did not sign this order');
  return o;
}
/** "I paid", for one checker: the text a payer signs. `code` is the checker's own, so the proof is of no use to others. */
export const payerText = ({ chainId, contract, reference, code }) => `Latheon Pay 3: I made this payment\nchain: ${chainId}\ncontract: ${contract.toLowerCase()}\npayment: ${hex(bytes(reference))}\nfor: ${code}`;
/** "I received", for one checker: the text the shop signs with the order's key. */
export const shopText = ({ chainId, contract, orderHash: h, code }) => `Latheon Pay 3: this payment was made to me\nchain: ${chainId}\ncontract: ${contract.toLowerCase()}\norder: ${hex(bytes(h))}\nfor: ${code}`;
/** A refund request: `orderHash` is the hash of the order the buyer's wallet made for its own outputs. */
export const refundText = ({ chainId, contract, reference, amount, orderHash: h }) => `Latheon Pay 3: refund request\nchain: ${chainId}\ncontract: ${contract.toLowerCase()}\npayment: ${hex(bytes(reference))}\nreturn: ${amount}\norder: ${hex(bytes(h))}`;
/** Reads an order that came from a relayer or mirror, against the hash from the QR code and the price shown there. */
export function readOrder(prover, text, { hash, price, chainId, contract, denominations }) {
  need(hex(orderHash(prover, text)) === hex(bytes(hash)), 'this is not the order of the QR code');
  const o = JSON.parse(text);
  need(o.format === ORDER_FORMAT, 'unknown kind of order');
  need(o.chainId === String(chainId) && o.contract === contract.toLowerCase(), 'the order is for another chain or contract');
  need(o.price === String(price), 'the price in the order is not the one shown');
  const outputs = o.outputs.map((x) => bytes(x)), sum = outputs.reduce((s, x) => s + BigInt(denominations[decodeOutput(x).pool] ?? need(false, 'unknown pool')), 0n);
  need(sum === BigInt(price), 'the shop\'s notes do not add up to the price');
  need(new Set(outputs.map((x) => hex(x.slice(1, 33)))).size === outputs.length && new Set(outputs.map((x) => hex(x.slice(33)))).size === outputs.length, 'the order lists a note twice');
  if (o.receipt !== undefined) o.receipt = checkReceipt(o.receipt, price);
  return { ...o, outputs };
}

// ---------------------------------------------------------------- the payment

/** Random order, so that the shop's notes and the change cannot be told apart by their place. */
export function shuffle(list) {
  const a = list.slice(), r = new Uint32Array(1);
  for (let i = a.length - 1; i > 0; i--) {
    const n = i + 1, top = Math.floor(2 ** 32 / n) * n;
    do globalThis.crypto.getRandomValues(r); while (r[0] >= top);
    [a[i], a[r[0] % n]] = [a[r[0] % n], a[i]];
  }
  return a;
}
/**
 * `claims`: [{ pool, claim }] sorted by pool. `outputs`: all encoded outputs in the order the reference was made for; the
 * first `now` of them are deposited in this transaction, the others wait for `complete`.
 */
export function payCalldata(prover, { claims, outputs, now = outputs.length, payerKey }) {
  need(claims.length >= 1 && claims.length <= MAX_CLAIMS, 'between 1 and 32 notes');
  need(outputs.length >= 1 && outputs.length <= MAX_OUTPUTS, 'between 1 and 64 outputs');
  const ins = concat(...claims.map(({ pool, claim }, i) => {
    const c = bytes(claim); need(c.length === CLAIM_BYTES, 'a claim is 78 bytes'); need(!i || claims[i - 1].pool <= pool, 'claims must be sorted by pool');
    return concat(Uint8Array.of(pool), c);
  }));
  const parts = [ins, concat(...outputs.slice(0, now)), concat(...outputs.slice(now).map((o) => laterEntry(prover, o)))].map(abiBytes);
  let off = 0x80; const heads = parts.map((p) => { const w = wordUint(off); off += p.length; return w; });
  return hex(concat(sel(prover, 'pay(bytes,bytes,bytes,bytes32)'), ...heads, bytes(payerKey), ...parts));
}
export const completeCalldata = (prover, outputs) => hex(concat(sel(prover, 'complete(bytes)'), wordUint(0x20), abiBytes(concat(...outputs))));
