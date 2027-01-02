// The wallet of V9 (docs/pq-release-design.md, step 5): one secret key for hybrid notes, the pools read from their
// events, and payments V3 through a relayer. The buyer's page, the shop's page and the demo use this one file.
//
//   HybridPools    the pools of one payment contract: deposits, what is spent or claimed, trees for the proofs;
//   HybridWallet   finds the notes of one key; pays orders, makes orders, refunds, joins small notes.
//
// A note paid through the fast path is only *claimed* for the 18 hours of the challenge window, and the pool's isSpent says
// no until then. So the wallet reads the claims themselves; asking the pool alone would show money that is gone.
//
// Not reviewed, not audited, local dev chain only.
import { bytes, concat, encodeDigest, encodeExt, hex, isAddress, readDigest, readUint, revertReason, wordAddress, wordUint } from './abi.js';
import { commitmentOf, noteFromMaster, nullifierOf } from './index.js';
import * as fast from './fast.js';
import * as P from './pay.js';
import * as onetime from './onetime.js';
import { planJoins } from './join.js';
import { makeReport } from './report.js';
import { MAX_MOVE } from './move.js';
import { DEPTH, STATEMENT, TAG } from './wasm.js';

const te = new TextEncoder(), COIN = 10n ** 18n;
const need = (ok, what) => { if (!ok) throw new Error(what); };
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const big = (b) => b.reduce((x, y) => (x << 8n) | BigInt(y), 0n);
const tag32 = (s) => { const b = new Uint8Array(32); b.set(te.encode(s)); return b; };

// ---------------------------------------------------------------- the key

/**
 * A wallet or a shop has one secret key: 32 random bytes. Everything comes from it, so one saved line restores all money:
 *   lane  = keccak(tag, chain, key, kind, k)      one operation: kind 1 the wallet's own notes, kind 2 an order of the shop,
 *                                                          kind 3 only signs: sales report number k
 *   note j of a lane: the classic half as V8 makes it from keccak("latheon.v9.classic", lane) mod p, the post-quantum half as
 *   index.js makes it from limbs(keccak("latheon.v9.pq", lane)). The halves share no secret a proof could show.
 * The lane also gives the one-time pair that signs the order or, for a payment, proves who paid.
 * Text: lkey1-<chain>-<64 hex digits>-<8 check digits>.
 */
export const LANE = { WALLET: 1, ORDER: 2, REPORT: 3 };
const checkOf = (prover, body) => hex(prover.keccak(te.encode(body)).slice(0, 4)).slice(2);
export const newKey = () => crypto.getRandomValues(new Uint8Array(32));
export function keyToString(prover, chainId, key) { const b = `lkey1-${BigInt(chainId)}-${hex(bytes(key)).slice(2)}`; return `${b}-${checkOf(prover, b)}`; }
export function keyFromString(prover, text) {
  const m = /^(lkey1-(\d{1,20})-([0-9a-f]{64}))-([0-9a-f]{8})$/.exec(String(text).trim()); need(m, 'not a Latheon key');
  need(checkOf(prover, m[1]) === m[4], 'the key has a typing error'); return { chainId: BigInt(m[2]), key: bytes('0x' + m[3]) };
}
const laneSecret = (prover, chainId, key, kind, k) => prover.keccak(concat(tag32('latheon.v9.lane'), wordUint(chainId), key, wordUint(kind), wordUint(k)));
const pairOf = (prover, host, [a, b]) => onetime.oneTimeKey(prover, a, host.ecdsa(b));
/** The notes and the signing pair of one lane. note(j): { sk, vk, pq: { spend, view }, classic, pqCommitment }. */
export function laneOf(prover, host, chainId, key, kind, k) {
  const secret = laneSecret(prover, chainId, key, kind, k), sub = (s) => concat(tag32(s), secret);
  const classicMaster = big(prover.keccak(sub('latheon.v9.classic'))) % fast.P_BN254, mk = { chainId, master: prover.keccakLimbs(sub('latheon.v9.pq')) }, made = [];
  let signer; const secrets = () => [prover.keccak(sub('latheon.v9.sign')), prover.keccak(sub('latheon.v9.ecdsa'))];
  return {
    kind, k, secrets,
    note(j) {
      return (made[j] ??= (() => {
        const c = host.noteKeys(classicMaster, chainId, j), q = noteFromMaster(prover, mk, '0x' + '00'.repeat(20), j);
        return { kind, k, j, sk: c.spendKey, vk: c.viewKey, pq: { spend: q.spend, view: q.view }, classic: host.commitment(c.spendKey, c.viewKey), pqCommitment: commitmentOf(prover, q) };
      })());
    },
    /** Slow (16 signatures are prepared), so only when something is signed. */
    pair: () => (signer ??= pairOf(prover, host, secrets())),
  };
}

// ---------------------------------------------------------------- the pools

/** All levels of a tree of depth 20 at once: about one hash a leaf, where inserting one by one takes twenty. */
function levelsOf(leaves, hash, zeros) {
  const levels = [leaves];
  for (let l = 0; l < DEPTH; l++) { const a = levels[l], up = []; for (let i = 0; i < a.length; i += 2) up.push(hash(a[i], a[i + 1] ?? zeros[l])); levels.push(up); }
  return { root: levels[DEPTH][0] ?? zeros[DEPTH], path: (i) => Array.from({ length: DEPTH }, (_, l) => levels[l][(i >> l) ^ 1] ?? zeros[l]) };
}

export class HybridPools {
  /** `contract`: the payment contract. `addresses`: its pools in its order; they are compared with the contract. `router`: the deposit router over the same pools. */
  static async connect({ rpc, prover, host, contract, addresses, router = null, fromBlock = 0 }) {
    const c = Object.assign(new HybridPools(), { rpc, prover, host, contract: contract.toLowerCase(), next: fromBlock });
    c.chainId = BigInt(await rpc.request({ method: 'eth_chainId', params: [] }));
    need(Number(readUint(await c.view(c.contract, 'poolCount()'), 0)) === addresses.length, 'the payment contract has another number of pools');
    c.list = await Promise.all(addresses.map(async (a, i) => {
      need(readUint(await c.view(c.contract, 'pools(uint256)', wordUint(i)), 0) === BigInt(a), `pool ${i} is not the payment contract's`);
      const address = a.toLowerCase(), [d, ctx, cctx] = await Promise.all([c.view(address, 'denomination()'), c.view(address, 'ctx()'), c.view(address, 'classicCtx()')]), denomination = readUint(d, 0);
      need(denomination > 0n && denomination % COIN === 0n, 'a pool\'s note is not a whole number of coins');
      return { i, address, denomination, coins: Number(denomination / COIN), ctx: readDigest(ctx, 0), classicCtx: readUint(cctx, 0), deposits: [], spent: new Set(), batches: new Map(), trees: null };
    }));
    need(c.list.every((p, i) => !i || (c.list[i - 1].coins > p.coins && c.list[i - 1].coins % p.coins === 0)), 'the pools are not in order of size');
    if (router) { c.router = router.toLowerCase(); need(Number(readUint(await c.view(c.router, 'poolCount()'), 0)) === addresses.length && (await Promise.all(c.list.map((p) => c.view(c.router, 'pools(uint256)', wordUint(p.i))))).every((x, i) => readUint(x, 0) === BigInt(addresses[i])), 'the router has other pools'); }
    c.coins = c.list.map((p) => p.coins);
    c.topics = Object.fromEntries(['Deposit(uint256,uint32[9],uint32,uint256)', 'Withdrawal(address,uint256,uint32[9],address,uint256,bytes32,uint8,uint256)', 'ClaimBatch(uint256,uint256,bool,bytes)', 'Expired(uint256,uint256)'].map((s) => [hex(prover.keccak(te.encode(s))), s.split('(')[0]]));
    return c;
  }
  view(to, signature, ...args) { return this.viewAt('latest', to, signature, ...args); }
  async viewAt(block, to, signature, ...args) { return bytes(await this.rpc.request({ method: 'eth_call', params: [{ to, data: hex(concat(this.prover.keccak(te.encode(signature)).slice(0, 4), ...args)) }, block] })); }
  async logs(from, to) {
    try { return await this.rpc.request({ method: 'eth_getLogs', params: [{ address: this.list.map((p) => p.address), topics: [Object.keys(this.topics)], fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16) }] }); }
    catch (e) { if (to - from < 1000) throw e; const mid = Math.floor((from + to) / 2); return [...await this.logs(from, mid), ...await this.logs(mid + 1, to)]; }   // an endpoint that refuses a wide range
  }
  /** Reads what is new. The pools say how many deposits they hold, so a list with a missing one or in another order is refused. */
  sync({ minBlock = 0 } = {}) { return (this.syncing ??= this.read(minBlock).finally(() => { this.syncing = null; })); }
  async read(minBlock) {
    let head; for (let i = 0; ; i++) { head = Number(await this.rpc.request({ method: 'eth_blockNumber', params: [] })); if (head >= minBlock) break; need(i < 60, 'the network did not answer in time'); await new Promise((ok) => setTimeout(ok, 500)); }
    if (head < this.next) return;
    const at = new Map(this.list.map((p) => [p.address, p])), logs = await this.logs(this.next, head), counts = await Promise.all(this.list.map((p) => this.viewAt('0x' + head.toString(16), p.address, 'nextIndex()'))), fresh = new Map(this.list.map((p) => [p.address, []]));
    for (const l of logs) {
      const p = at.get(l.address.toLowerCase()), d = bytes(l.data), topic = this.topics[l.topics[0]];
      if (topic === 'Deposit') fresh.get(p.address).push({ index: Number(readUint(d, 10)), classic: readUint(d, 0), pq: readDigest(d, 1), time: Number(readUint(d, 11)), block: Number(l.blockNumber), tx: l.transactionHash });
      else if (topic === 'Withdrawal') { p.spent.add('c' + hex(fast.classicKey(this.prover, readUint(d, 0)))); p.spent.add('q' + hex(fast.pqKey(this.prover, readDigest(d, 1)))); }
      else if (topic === 'ClaimBatch') { const list = fast.splitClaims(hex(d.slice(96, 96 + Number(readUint(d, 2))))).map((c) => fast.decodeClaim(c)); p.batches.set(Number(BigInt(l.topics[1])), list); for (const c of list) { p.spent.add('c' + hex(c.classicKey)); p.spent.add('q' + hex(c.pqKey)); } }
      else { const c = p.batches.get(Number(BigInt(l.topics[1])))?.[Number(readUint(d, 0))]; if (c) { p.spent.delete('c' + hex(c.classicKey)); p.spent.delete('q' + hex(c.pqKey)); } }   // a claim nobody defended: the note is free again
    }
    for (const p of this.list) { const all = [...p.deposits, ...fresh.get(p.address).sort((a, b) => a.index - b.index)]; need(all.length === Number(readUint(counts[p.i], 0)) && all.every((x, i) => x.index === i), 'The list of deposits is incomplete. Please try again.'); if (all.length !== p.deposits.length) { p.deposits = all; p.trees = null; p.at = new Map(all.map((d) => [d.classic, d])); } }
    this.next = head + 1;
  }
  /** Both trees of a pool, checked against the roots the pool itself keeps for that number of deposits. */
  trees(p) { return (p.trees ??= this.buildTrees(p).catch((e) => { p.trees = null; throw e; })); }
  async buildTrees(p) {
    const { prover, host } = this; this.zeros ??= Array.from({ length: DEPTH }).reduce((z) => [...z, prover.hash(TAG.NODE, z.at(-1), z.at(-1))], [Array(9).fill(0)]);
    const classic = levelsOf(p.deposits.map((d) => d.classic), host.hash2, host.zeros), pq = levelsOf(p.deposits.map((d) => d.pq), (a, b) => prover.hash(TAG.NODE, a, b), this.zeros), last = p.deposits.length - 1;
    const roots = concat(wordUint(classic.root), ...pq.root.map((x) => wordUint(x).slice(28)));
    need(hex(await this.view(p.address, 'rootsHash(uint256)', wordUint(last))) === hex(prover.keccak(roots)), 'The list of deposits does not match the pool. Please try again.');
    return { classic, pq, last };
  }
  isSpent(p, note) {
    const c = hex(fast.classicKey(this.prover, this.host.nullifier(note.sk, note.vk, p.classicCtx))), q = hex(fast.pqKey(this.prover, nullifierOf(this.prover, note.pq, p.ctx)));
    return p.spent.has('c' + c) || p.spent.has('q' + q);
  }
  /** The deposits of these outputs among what was read, null for one that is not there. No request: call sync() first. */
  depositsOf(outputs) { return outputs.map((o) => { const x = P.decodeOutput(o), d = this.list[x.pool].at?.get(x.classic); return d && same(d.pq, x.pq) ? d : null; }); }
  /**
   * The payment that made these outputs: { reference, payerKey, txHash, time }, or null when they are not all there. The outputs of a large
   * payment arrive in two transactions, and only the first one names the payment.
   */
  async paymentOf(outputs) {
    await this.sync(); const ds = this.depositsOf(outputs); if (!ds.length || ds.includes(null)) return null;
    const topic = hex(this.prover.keccak(te.encode('Payment(bytes32,bytes32,uint256)'))), at = (l, d) => ({ reference: l.topics[1].slice(0, 34), payerKey: l.data.slice(0, 66), txHash: l.transactionHash, time: d.time });
    for (const d of new Map(ds.map((x) => [x.tx, x])).values()) { const r = await this.rpc.request({ method: 'eth_getTransactionReceipt', params: [d.tx] }), l = r?.logs.find((x) => x.address.toLowerCase() === this.contract && x.topics[0] === topic); if (l) return at({ ...l, transactionHash: d.tx }, d); }
    const d = ds.reduce((a, b) => (b.block < a.block ? b : a)), logs = await this.rpc.request({ method: 'eth_getLogs', params: [{ address: this.contract, topics: [topic], fromBlock: '0x' + Math.max(0, d.block - 1000).toString(16), toBlock: '0x' + d.block.toString(16) }] });
    const l = logs.filter((x) => readUint(bytes(x.data), 1) > 0n).at(-1); return l ? at(l, d) : null;   // the last payment that left outputs for later
  }
  async outputState(out) { return Number(readUint(await this.view(this.contract, 'outputState(bytes32)', this.prover.keccak(out)), 0)); }
  /** True when every output is a deposit of its pool. One question while nothing has come. */
  async allIn(outputs) { const is = async (o) => { const x = P.decodeOutput(o); return readUint(await this.view(this.list[x.pool].address, 'commitmentInPool(uint32[9])', encodeDigest(x.pq)), 0) === 1n; }; return (await is(outputs[0])) && (await Promise.all(outputs.slice(1).map(is))).every(Boolean); }
}

// ---------------------------------------------------------------- choosing notes

/**
 * The fewest notes that reach `price`; among those the smallest sum, so the change is small. `sizes`: coins per pool,
 * descending. Null when there is too little, or when it takes more than `max` notes: then joining helps (`join`).
 */
export function chooseNotes(unspent, price, sizes, max = 16) {
  const by = sizes.map((_, i) => unspent.filter((n) => n.pool === i)); let count = 0, sum = 0;
  by.forEach((l, i) => l.forEach(() => { if (sum < price) { sum += sizes[i]; count++; } }));
  if (sum < price || count > max) return null;
  const reach = sizes.map((_, i) => { const r = [0]; for (let x = i; x < sizes.length; x++) for (let c = 0; c < by[x].length && r.length <= count; c++) r.push(r.at(-1) + sizes[x]); return r; });
  let best = null;
  const go = (i, left, total, c) => {
    if (best && (best.sum === price || total >= best.sum)) return;
    if (!left) { if (total >= price) best = { c: c.slice(), sum: total }; return; }
    if (i === sizes.length || reach[i].length <= left || total + reach[i][left] < price) return;
    for (let k = Math.min(left, by[i].length); k >= 0; k--) { c[i] = k; go(i + 1, left - k, total + k * sizes[i], c); } c[i] = 0;
  };
  go(0, count, 0, sizes.map(() => 0));
  return { notes: best.c.flatMap((k, i) => by[i].slice(0, k)), sum: best.sum, change: best.sum - price };
}

// ---------------------------------------------------------------- papers: what the shop and the buyer leave for each other

// Orders and refund requests are too long for a QR code, so they lie at the relayer, encrypted. The QR code carries the 32-byte
// secret; the number under which the paper lies and the AES-256 key are made from it. So the relayer can neither read a paper nor
// change it, and sees no price. Every secret is used for one paper only, so a fixed nonce is safe.
const b64 = (b) => btoa(Array.from(b, (x) => String.fromCharCode(x)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const un64 = (s) => { need(/^[\w-]*$/.test(s), 'not base64'); return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)); };
const paperOf = async (prover, secret) => { const k = (s) => prover.keccak(concat(tag32(s), secret)); return { id: hex(k('latheon.paper.id')), key: await crypto.subtle.importKey('raw', k('latheon.paper.key'), 'AES-GCM', false, ['encrypt', 'decrypt']) }; };
const NONCE = { name: 'AES-GCM', iv: new Uint8Array(12) };
export async function leavePaper(prover, relayer, value) {
  const secret = crypto.getRandomValues(new Uint8Array(32)), p = await paperOf(prover, secret); await relayer.put(p.id, b64(new Uint8Array(await crypto.subtle.encrypt(NONCE, p.key, te.encode(JSON.stringify(value)))))); return b64(secret);
}
export async function readPaper(prover, relayer, code) {
  const secret = un64(code); need(secret.length === 32, 'This code is damaged'); const p = await paperOf(prover, secret), data = un64(await relayer.get(p.id));
  try { return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt(NONCE, p.key, data))); } catch { throw new Error('This code is damaged'); }
}

/** The same for something longer than one paper: parts, and a first paper that names them. */
export async function leaveLong(prover, relayer, value) {
  const text = JSON.stringify(value), size = 14000, parts = []; for (let i = 0; i < text.length; i += size) parts.push(await leavePaper(prover, relayer, text.slice(i, i + size))); need(parts.length <= 100, 'This is too long to send'); return leavePaper(prover, relayer, { parts });
}
export async function readLong(prover, relayer, code) {
  const first = await readPaper(prover, relayer, code); need(Array.isArray(first?.parts) && first.parts.length <= 100, 'This code is damaged'); const parts = []; for (const c of first.parts) parts.push(await readPaper(prover, relayer, c));
  try { return JSON.parse(parts.join('')); } catch { throw new Error('This code is damaged'); }
}

// ---------------------------------------------------------------- a till that cannot spend

/**
 * A shop can let somebody else make orders in its name: a cashier's device, or a marketplace that sells goods of many shops. The
 * till gets a *book*: for a number of future orders the commitments of the notes, which only receive, and the secrets that sign the order.
 * The keys of the notes stay with the shop, so a till can neither spend nor see what becomes of the money.
 *
 * What it could do: leave the shop's notes out and put its own in. Then the sale is missing at the shop, and the customer holds an order signed
 * with the shop's pair that proves it. So a book goes only to somebody one has an agreement with.
 */
export const BOOK_FORMAT = 'latheon-till/1', BOOK_NOTES = 20;   // 20 notes: every price up to 9,999
export class Till {
  /** `store` must be this book's own. */
  constructor({ prover, host, relayer, book, coins, store, clock = () => Math.floor(Date.now() / 1000) }) {
    need(book?.format === BOOK_FORMAT && Array.isArray(book.lanes), 'This is not a book of a shop'); Object.assign(this, { prover, host, relayer, book, coins, store, clock });
  }
  get left() { return this.book.lanes.length - this.store.get('used', 0); }
  get orders() { return this.store.get('orders', []); }
  outputs(o) { const n = un64(this.book.lanes.find((x) => x.k === o.k).notes); return P.split(o.price, this.coins).map((pool, j) => { const b = n.slice(68 * j, 68 * j + 68); need(b.length === 68, 'This price needs more notes than the book has'); return concat(Uint8Array.of(pool), b); }); }
  async newOrder(price, { shop = this.book.shop, items = [] } = {}) {
    const used = this.store.get('used', 0), lane = this.book.lanes[used]; need(lane, 'This shop has no orders left here. It has to send a new link.'); P.checkReceipt({ shop, number: 1, items }, price);
    const o = { k: lane.k, price, time: this.clock(), receipt: { shop, number: lane.k + 1, items } }, outputs = this.outputs(o); this.store.set('used', used + 1); need(this.store.get('used', 0) === used + 1, 'This browser does not allow the page to keep its data');
    const s = un64(lane.sign), pair = pairOf(this.prover, this.host, [s.slice(0, 32), s.slice(32, 64)]), text = P.encodeOrder({ chainId: this.book.chainId, contract: this.book.contract, price, time: o.time, outputs, key: pair.key, receipt: o.receipt });
    const order = { ...o, hash: hex(P.orderHash(this.prover, text)), code: await leavePaper(this.prover, this.relayer, await P.signOrder(text, pair)) }; this.store.set('orders', [...this.orders, order]); return order;
  }
}
/** One payment for the orders of several shops: a paper that names them. Returns the code for the QR code. */
export const leaveBasket = (prover, relayer, { market = '', orders }) => leavePaper(prover, relayer, { market, orders: orders.map((o) => ({ code: o.code, price: o.price })) });

// ---------------------------------------------------------------- the wallet

/** The relayer of payments V3 over HTTP (pq/relayer/pay.mjs). */
export class PayRelayer {
  constructor(url, { fetch: f = (...a) => globalThis.fetch(...a), timeoutMs = 60000 } = {}) { Object.assign(this, { url: url.replace(/\/$/, ''), fetch: f, timeoutMs }); }
  async ask(path, body) {
    let r, j; try { r = await this.fetch(this.url + path, { ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(this.timeoutMs) }); j = await r.json(); }
    catch { const e = new Error('The relayer did not answer'); e.noAnswer = true; throw e; }
    if (!r.ok) { const e = new Error(j.error ?? 'The relayer refused'); e.status = r.status; throw e; } return j;
  }
  status() { return this.ask('/status'); }
  async get(id) { return (await this.ask('/papers/' + id)).data; }
  put(id, data) { return this.ask('/papers', { id, data }); }
  pay(body) { return this.ask('/pay', body); }
  withdraw(body) { return this.ask('/withdraw', body); }
  move(body) { return this.ask('/move', body); }
}

const GAP = { [LANE.WALLET]: 50, [LANE.ORDER]: 300 }, KEPT = 50;   // lanes in a row without a deposit: failed payments, orders nobody paid

export class HybridWallet {
  /** `store`: { get(name, default), set(name, value) }, kept by the browser; `set` must have written when it returns. */
  constructor({ pools, relayer, key, store = memoryStore(), clock = () => Math.floor(Date.now() / 1000) }) {
    Object.assign(this, { pools, relayer, key: bytes(key), store, clock, lanes: new Map(), prover: pools.prover, host: pools.host });
  }
  get text() { return keyToString(this.prover, this.pools.chainId, this.key); }
  lane(kind, k) { const id = kind + ':' + k; if (!this.lanes.has(id)) this.lanes.set(id, laneOf(this.prover, this.host, this.pools.chainId, this.key, kind, k)); return this.lanes.get(id); }
  /** The next unused lane, written down before it is used: a number must never serve twice. */
  async take(kind) {
    const name = 'next-' + kind; let k = this.store.get(name, null);
    if (k === null) k = (await this.scan()).next[kind];   // a key restored in a new browser
    k = Math.max(k, this.state?.next[kind] ?? 0); this.store.set(name, k + 1); need(this.store.get(name, 0) === k + 1, 'This browser does not allow the page to keep its data'); return this.lane(kind, k);
  }
  /** The number of an operation that was never sent anywhere (the person refused it in their browser wallet) is used for the next one. */
  giveBack(kind, k) { const name = 'next-' + kind; if (this.store.get(name, 0) === k + 1) this.store.set(name, k); }
  out(pool, note) { return P.encodeOutput({ pool, classic: note.classic, pq: note.pqCommitment }); }
  /** New notes worth `coins`, in one lane: [{ ...note, pool }]. */
  notesFor(lane, coins) { return P.split(coins, this.pools.coins).map((pool, j) => ({ ...lane.note(j), pool })); }

  /** All notes of the key: { notes, unspent, balance, next }. A note whose halves do not belong together is left out and counted in `damaged`. */
  async scan(o) {
    await this.pools.sync(o); const at = new Map(), notes = [], next = {}; let damaged = 0;
    for (const p of this.pools.list) for (const d of p.deposits) { const l = at.get(d.classic); if (l) l.push([p, d]); else at.set(d.classic, [[p, d]]); }
    for (const kind of [LANE.WALLET, LANE.ORDER]) {
      let last = -1;
      for (let k = 0; k <= last + GAP[kind]; k++) for (let j = 0; j < P.MAX_OUTPUTS; j++) {
        const n = this.lane(kind, k).note(j), found = at.get(n.classic); if (!found) break; last = k;
        for (const [p, d] of found) if (same(d.pq, n.pqCommitment)) notes.push({ ...n, pool: p.i, coins: p.coins, index: d.index, spent: this.pools.isSpent(p, n) }); else damaged++;
      }
      next[kind] = last + 1;
    }
    const unspent = notes.filter((n) => !n.spent);
    return (this.state = { notes, unspent, balance: unspent.reduce((s, n) => s + n.coins, 0), next, damaged });
  }

  // -------- paying

  /** The order of a QR code: { code, price }, checked: price, sum of the notes, both signatures. */
  async loadOrder({ code, price }) {
    const signed = await readPaper(this.prover, this.relayer, code); need(signed && typeof signed.order === 'string', 'This is not an order'); const hash = hex(P.orderHash(this.prover, signed.order));
    const o = P.readSignedOrder(this.prover, signed, { hash, price, chainId: this.pools.chainId, contract: this.pools.contract, denominations: this.pools.coins, recover: this.host.recover });
    return { ...o, hash, price: Number(price), signed };
  }
  /**
   * Makes a payment with all its proofs; nothing is sent, so it can be made while the buyer reads the price. `outputs`: what is
   * paid (encoded). `notes`: what pays. The rest becomes change in a new lane of this key.
   */
  async prepare({ outputs, price, notes, onProof }) {
    const st = this.state ?? await this.scan(), picked = notes ?? chooseNotes(st.unspent, price, this.pools.coins)?.notes;
    if (!picked) throw new Error(st.balance < price ? 'Not enough private money for this price' : 'This payment needs more than 16 notes. Join small notes first.');
    const sum = picked.reduce((s, n) => s + n.coins, 0), info = await this.relayer.status(), { chainId, contract, list } = this.pools;
    need(info.contract === contract && info.chainId === String(chainId) && info.pools.length === list.length && info.pools.every((p, i) => p.address === list[i].address), 'The relayer serves another payment contract');
    for (const p of list) { const n = picked.filter((x) => x.pool === p.i).length; need(!n || BigInt(info.pools[p.i].vault) >= BigInt(n) * p.denomination, 'The relayer has too little money for this payment right now'); }
    const lane = await this.take(LANE.WALLET), change = sum > price ? this.notesFor(lane, sum - price) : [], all = P.shuffle([...outputs, ...change.map((n) => this.out(n.pool, n))]); need(all.length <= P.MAX_OUTPUTS, 'too many notes in one payment');
    const payerKey = lane.pair().key, reference = P.paymentReference(this.prover, { chainId, contract, outputsHash: P.outputsHash(this.prover, all), payerKey }), sorted = picked.slice().sort((a, b) => a.pool - b.pool); let done = 0;
    const proven = await Promise.all(sorted.map(async (n) => {   // all notes at once: how many really run together is up to the prover
      const p = list[n.pool], t = await this.pools.trees(p), pqNullifier = nullifierOf(this.prover, n.pq, p.ctx), classicNullifier = this.host.nullifier(n.sk, n.vk, p.classicCtx);
      const claim = fast.encodeClaim(this.prover, { pqNullifier, classicNullifier, index: t.last, recipient: contract, relayerIndex: info.pools[n.pool].relayerIndex, reference: hex(reference) });
      const ext = fast.claimExt(claim, { relayer: info.address, denomination: p.denomination, chainId });
      const [g, s] = await this.proveNote(n, ext);
      onProof?.(++done, picked.length); return [{ pool: n.pool, claim: hex(claim) }, fast.proofEntry({ claim, classicRoot: g.root, classicNullifier, root: s.public[0], nullifier: s.public[1], classicProof: g.proof, proof: s.proof })];
    })), claims = proven.map((x) => x[0]), entries = proven.map((x) => x[1]);
    return { body: { claims, entries, outputs: all.map(hex), payerKey: hex(payerKey) }, reference: hex(reference), lane: lane.k, spent: picked, price, change: sum - price, outputs: all };
  }
  /** Both proofs of one note for one `ext`: [classic, post-quantum]. */
  async proveNote(n, ext) {
    const p = this.pools.list[n.pool], t = await this.pools.trees(p);
    const [g, s] = await Promise.all([this.host.prove({ sk: n.sk, vk: n.vk, path: t.classic.path(n.index), index: n.index, root: t.classic.root, ctx: p.classicCtx, ext }), this.provePq([...n.pq.spend, ...n.pq.view, ...t.pq.path(n.index).flat(), n.index, ...p.ctx, ...this.prover.keccakLimbs(encodeExt(ext))])]);
    need(g.root === t.classic.root && g.nullifier === this.host.nullifier(n.sk, n.vk, p.classicCtx) && same(s.public[0], t.pq.root) && same(s.public[1], nullifierOf(this.prover, n.pq, p.ctx)), 'The prover returned something else than asked'); return [g, s];
  }
  /** One STARK proof. A page may replace it with a worker. */
  provePq(words) { return this.prover.prove(STATEMENT.WITHDRAW, words); }
  /** Sends a prepared payment and waits until all outputs are in their pools. */
  async send(p) {
    let r; try { r = await this.relayer.pay(p.body); } catch (e) { if (!e.noAnswer && e.status < 500) throw e; r = { state: 'unknown', error: e }; }   // an answer can be lost after the money moved: the chain knows
    for (let i = 0; r.state !== 'paid' && !(await this.pools.allIn(p.outputs)); i++) {
      if (i >= (r.error && !r.error.noAnswer ? 4 : 30)) { if (r.state === 'unknown' && !(await this.pools.outputState(p.outputs[0]))) throw r.error; return { ...r, state: 'finishing' }; }
      await new Promise((ok) => setTimeout(ok, 500));
    }
    this.store.set('payments', { ...this.store.get('payments', {}), [p.reference]: { lane: p.lane, price: p.price, change: p.change, time: this.clock(), txHash: r.txHash ?? null, signed: 0, ...(p.orders ? { orders: p.orders.map((o) => ({ hash: o.hash, price: o.price })) } : {}) } }); p.orders?.forEach((o) => this.keepReceipt(o)); this.trim();
    await this.scan({ minBlock: r.block ?? 0 }); return { ...r, state: 'paid', reference: p.reference };
  }
  /** The signed orders this wallet paid are its receipts. They are large, so only the newest keep their signature. */
  trim() { const all = this.store.get('receipts', {}), ids = Object.keys(all); if (ids.length <= KEPT) return; for (const id of ids.sort((a, b) => all[b].time - all[a].time).slice(KEPT)) delete all[id].signed; this.store.set('receipts', all); }
  /** Keeps the signed order of a payment: { price, time, receipt, signed }. Found again by the order's hash. */
  keepReceipt(order) { this.store.set('receipts', { ...this.store.get('receipts', {}), [order.hash]: { price: order.price, time: order.time, receipt: order.receipt ?? null, signed: order.signed } }); }
  /** One payment of a QR code: { code, price }, or { code, price, many: true } for the orders of several shops. Returns { market, price, orders, outputs }. */
  async load(qr) {
    if (!qr.many) { const o = await this.loadOrder(qr); return { market: '', price: o.price, orders: [o], outputs: o.outputs }; }
    const b = await readPaper(this.prover, this.relayer, qr.code); need(Array.isArray(b?.orders) && b.orders.length >= 1 && b.orders.length <= 20 && typeof b.market === 'string' && b.market.length <= P.MAX_NAME, 'This is not an order');
    const orders = await Promise.all(b.orders.map((x) => this.loadOrder(x))), outputs = orders.flatMap((o) => o.outputs), sum = orders.reduce((s, o) => s + o.price, 0); need(sum === Number(qr.price), 'the price in the order is not the one shown'); need(new Set(outputs.map(hex)).size === outputs.length, 'This is not an order');
    return { market: b.market, price: sum, orders, outputs };
  }
  async pay(qr, o = {}) { const x = await this.load(qr), p = await this.prepare({ outputs: x.outputs, price: x.price, ...o }); p.orders = x.orders; return this.send(p); }

  // -------- being paid

  /** A new order, signed and left at the relayer. Returns what the QR code carries and what the shop keeps. */
  async newOrder(price, { shop = '', items = [] } = {}) {
    if (items.length || shop) P.checkReceipt({ shop, number: 1, items }, price); P.split(price, this.pools.coins);   // before a number is used
    const lane = await this.take(LANE.ORDER), o = { k: lane.k, price, time: this.clock(), ...(items.length || shop ? { receipt: { shop, number: lane.k + 1, items } } : {}) }, text = this.orderText(o);
    const order = { ...o, hash: hex(P.orderHash(this.prover, text)), code: await leavePaper(this.prover, this.relayer, await P.signOrder(text, lane.pair())) }; this.store.set('orders', { ...this.store.get('orders', {}), [lane.k]: order }); return order;
  }
  /** A book for a till (see Till): `count` future orders that somebody else may make in the shop's name. */
  async makeBook(count, { shop = '', goods = [] } = {}) {
    need(Number.isInteger(count) && count >= 1 && count <= 100, 'between 1 and 100 orders'); const lanes = [];
    for (let i = 0; i < count; i++) { const l = await this.take(LANE.ORDER); lanes.push({ k: l.k, sign: b64(concat(...l.secrets())), notes: b64(concat(...Array.from({ length: BOOK_NOTES }, (_, j) => this.out(0, l.note(j)).slice(1)))) }); }
    const books = this.store.get('books', []); this.store.set('books', [...books, [lanes[0].k, lanes.at(-1).k]]); return { format: BOOK_FORMAT, chainId: String(this.pools.chainId), contract: this.pools.contract, shop, goods, lanes };
  }
  inBook(k) { return this.store.get('books', []).some(([a, b]) => k >= a && k <= b); }
  /** Takes the sales a till made, so that they stand in the shop's list and report. Each must be exactly the order its key would make. */
  addSales(list) {
    need(Array.isArray(list), 'This is not a list of sales'); const all = this.store.get('orders', {}); let added = 0;
    for (const o of list) { const r = { k: o.k, price: o.price, time: o.time, receipt: o.receipt }; let same = false; try { same = Number.isInteger(o.k) && this.inBook(o.k) && hex(P.orderHash(this.prover, this.orderText(r))) === o.hash; } catch { /* not an order at all */ } need(same, 'A sale in this list was not made for this shop'); if (!all[o.k]) { all[o.k] = { ...r, hash: o.hash, code: o.code }; added++; } }
    this.store.set('orders', all); return added;
  }
  /** Notes and key of an order come from the shop's key, so the shop keeps only { k, price, time, receipt } and makes the same text again. */
  orderText(o) { const lane = this.lane(LANE.ORDER, o.k); return P.encodeOrder({ chainId: this.pools.chainId, contract: this.pools.contract, price: o.price, time: o.time, outputs: this.orderOutputs(o), key: lane.pair().key, receipt: o.receipt }); }
  orderOutputs(o) { return this.notesFor(this.lane(LANE.ORDER, o.k), o.price).map((n) => this.out(n.pool, n)); }
  isPaid(order) { return this.pools.allIn(this.orderOutputs(order)); }
  paymentOf(order) { return this.pools.paymentOf(this.orderOutputs(order)); }

  // -------- proofs for one checker: `code` is the checker's own, so a proof is of no use to anybody else

  /** `hash`: which order, when the payment was for several. */
  async provePaid(reference, code, hash) {
    const all = this.store.get('payments', {}), p = all[reference], r = p && this.store.get('receipts', {})[hash ?? p.orders?.[0].hash]; need(r && r.signed, 'This browser has no receipt of that payment'); need(p.signed < onetime.SIGNATURES, 'This payment has no signatures left');
    this.store.set('payments', { ...all, [reference]: { ...p, signed: p.signed + 1 } }); const pair = this.lane(LANE.WALLET, p.lane).pair(), { chainId, contract } = this.pools;
    return leavePaper(this.prover, this.relayer, { side: 'payer', order: r.signed, reference, payerKey: hex(pair.key), root: hex(pair.root), signature: hex(await pair.sign(P.payerText({ chainId, contract, reference, code }), p.signed)) });
  }
  async proveReceived(order, code) {
    const all = this.store.get('orders', {}), used = all[order.k].proofs ?? 0; need(used + 1 < onetime.SIGNATURES, 'This payment has no signatures left'); all[order.k].proofs = used + 1; this.store.set('orders', all);
    const pair = this.lane(LANE.ORDER, order.k).pair(), text = this.orderText(order), { chainId, contract } = this.pools;   // signature 0 is the order's own
    return leavePaper(this.prover, this.relayer, { side: 'shop', order: await P.signOrder(text, pair), root: hex(pair.root), signature: hex(await pair.sign(P.shopText({ chainId, contract, orderHash: hex(P.orderHash(this.prover, text)), code }), used + 1)) });
  }

  // -------- the sales report (report.js)

  /** Closes the day: every order since the last report, older ones paid since, and refunds. Moves no money. Returns the report's text; keeps a short record. */
  async closeDay(settings) {
    await this.scan(); const made = await makeReport(this, settings), list = this.store.get('reports', []); this.store.set('reports', [...list, made.record]); need(this.store.get('reports', []).length === list.length + 1, 'This browser does not allow the page to keep its data');
    const refunds = this.store.get('refunds', {}); for (const x of Object.values(refunds)) delete x.request; this.store.set('refunds', refunds); return made;
  }

  // -------- refunds, joining, deposits

  /** The buyer's request for money back: an order of its own notes, signed, and the request signed by the pair of the payment. Returns the code for the shop. */
  async askRefund(reference, amount, which) {
    const all = this.store.get('payments', {}), p = all[reference], of = p?.orders?.find((o) => o.hash === (which ?? p.orders[0].hash)); need(of, 'This wallet did not make that payment'); need(amount >= 1 && amount <= of.price, 'A refund is at most the price paid'); need(p.signed < onetime.SIGNATURES, 'This payment has no signatures left');
    const lane = await this.take(LANE.WALLET), notes = this.notesFor(lane, amount), own = lane.pair(), { chainId, contract } = this.pools;
    const text = P.encodeOrder({ chainId, contract, price: amount, time: this.clock(), outputs: notes.map((n) => this.out(n.pool, n)), key: own.key }), signed = await P.signOrder(text, own), hash = hex(P.orderHash(this.prover, text));
    this.store.set('payments', { ...all, [reference]: { ...p, signed: p.signed + 1 } });   // the leaf is used up before the signature leaves
    const payer = this.lane(LANE.WALLET, p.lane).pair(), request = P.refundText({ chainId, contract, reference, amount, orderHash: hash });
    return leavePaper(this.prover, this.relayer, { reference, amount, orderHash: hash, payerKey: hex(payer.key), root: hex(payer.root), signature: hex(await payer.sign(request, p.signed)), order: signed });
  }
  readRefund(code) { return readPaper(this.prover, this.relayer, code); }
  /** What the shop checks before it pays: the request is signed by whoever made that payment, and the payment paid `order`. */
  async checkRefund(req, order) {
    const { chainId, contract } = this.pools, back = Object.values(this.store.get('refunds', {})).filter((x) => x.order === order.hash).reduce((s, x) => s + x.amount, 0);
    need(Number.isInteger(req.amount) && req.amount >= 1 && req.amount + back <= order.price, `At most ${order.price - back} can be returned for this order`);
    need(onetime.verify(this.prover, { key: req.payerKey, root: req.root, text: P.refundText({ chainId, contract, reference: req.reference, amount: req.amount, orderHash: req.orderHash }), signature: req.signature, recover: this.host.recover }), 'The request is not signed by the payer');
    const pay = await this.paymentOf(order); need(pay && pay.reference === req.reference && pay.payerKey === req.payerKey, 'This request is for another payment');
    return { amount: req.amount, left: order.price - back - req.amount };
  }
  async refund(req, order, o) {
    await this.checkRefund(req, order); const back = P.readSignedOrder(this.prover, req.order, { hash: req.orderHash, price: req.amount, chainId: this.pools.chainId, contract: this.pools.contract, denominations: this.pools.coins, recover: this.host.recover });
    this.store.set('refunds', { ...this.store.get('refunds', {}), [req.orderHash]: { order: order.hash, k: order.k, amount: req.amount, time: this.clock(), request: req } });   // counted before it is paid, so that two at once cannot exceed the price
    try { await this.scan(); const r = await this.send(await this.prepare({ outputs: back.outputs, price: req.amount, ...o })), all = this.store.get('refunds', {}); all[req.orderHash].done = true; this.store.set('refunds', all); return r; }
    catch (e) { if (!(await this.pools.allIn(back.outputs).catch(() => true))) { const all = this.store.get('refunds', {}); delete all[req.orderHash]; this.store.set('refunds', all); } throw e; }
  }
  /** One round of joining small notes (join.js). Returns how many payments were made; 0 when nothing is left to join. */
  async join({ maxPayments = Infinity, onPayment, onProof } = {}) {
    const { unspent } = await this.scan(), plan = planJoins(unspent, this.pools.coins, { maxPayments }); let done = 0;
    for (const j of plan) {
      const lane = await this.take(LANE.WALLET), price = j.notes.reduce((s, n) => s + n.coins, 0);
      await this.send(await this.prepare({ outputs: j.outputs.map((pool, i) => this.out(pool, lane.note(i))), price, notes: j.notes, onProof })); onPayment?.(++done, plan.length);
    }
    return plan.length;
  }
  /** A deposit of any amount through the router, at most 24 notes: { to, data, value }. The address that sends it is visible. */
  async depositTx(coins) {
    need(this.pools.router, 'This wallet was opened without a deposit router'); const parts = P.split(coins, this.pools.coins); need(parts.length <= 24, 'This amount needs more than 24 notes. Deposit it in parts.');
    const lane = await this.take(LANE.WALLET), ns = parts.map((_, j) => lane.note(j)), n = ns.length, value = BigInt(coins) * COIN;
    const data = concat(this.prover.keccak(te.encode('deposit(uint256,uint256[],uint32[9][])')).slice(0, 4), wordUint(value), wordUint(0x60), wordUint(0x60 + 32 * (1 + n)), wordUint(n), ...ns.map((x) => wordUint(x.classic)), wordUint(n), ...ns.map((x) => encodeDigest(x.pqCommitment)));
    return { to: this.pools.router, value, data: hex(data), lane: lane.k, notes: n };
  }
  /** One note straight into one pool: { to, data, value }. */
  async noteTx(pool) {
    const lane = await this.take(LANE.WALLET), n = lane.note(0), p = this.pools.list[pool];
    return { to: p.address, value: p.denomination, data: hex(concat(this.prover.keccak(te.encode('deposit(uint256,uint32[9])')).slice(0, 4), wordUint(n.classic), encodeDigest(n.pqCommitment))) };
  }

  // -------- leaving the pools

  /**
   * Takes `coins` out to an ordinary address. The relayer sends it and pays at once, so `to` needs no coin and never signed anything. When the notes do not
   * give the amount exactly, a payment to oneself makes the change first. One transaction for every size of note: { sent: [{ pool, coins, txHash }] }.
   * Everyone sees `to` and the amount; not where the money came from.
   */
  async withdraw(coins, to, { onProof, onStep } = {}) {
    need(Number.isInteger(coins) && coins > 0, 'The amount must be a whole number'); to = this.checkAddress(to); await this.scan(); let pick = chooseNotes(this.state.unspent, coins, this.pools.coins);
    if (!pick) throw new Error(this.state.balance < coins ? 'Not enough private money for this amount' : 'This amount needs more than 16 notes. Join small notes first.');
    if (pick.change) { onStep?.('change'); const lane = await this.take(LANE.WALLET); await this.send(await this.prepare({ outputs: this.notesFor(lane, coins).map((n) => this.out(n.pool, n)), price: coins, notes: pick.notes, onProof })); pick = { notes: this.state.unspent.filter((n) => n.kind === LANE.WALLET && n.k === lane.k) }; need(pick.notes.reduce((s, n) => s + n.coins, 0) === coins, 'The list of deposits is incomplete. Please try again.'); }
    const info = await this.relayer.status(), sent = []; let done = 0; onStep?.('proof');
    const bodies = await Promise.all([...new Set(pick.notes.map((n) => n.pool))].map(async (i) => {
      const p = this.pools.list[i], ns = pick.notes.filter((n) => n.pool === i); need(info.pools[i]?.address === p.address, 'The relayer serves another payment contract'); need(BigInt(info.pools[i].vault) >= BigInt(ns.length) * p.denomination, 'The relayer has too little money for this payment right now');
      const t = await this.pools.trees(p), made = await Promise.all(ns.map(async (n) => {
        const classicNullifier = this.host.nullifier(n.sk, n.vk, p.classicCtx), claim = fast.encodeClaim(this.prover, { pqNullifier: nullifierOf(this.prover, n.pq, p.ctx), classicNullifier, index: t.last, recipient: to, relayerIndex: info.pools[i].relayerIndex, reference: hex(crypto.getRandomValues(new Uint8Array(16))) });
        const [g, s] = await this.proveNote(n, fast.claimExt(claim, { relayer: info.address, denomination: p.denomination, chainId: this.pools.chainId })); onProof?.(++done, pick.notes.length);
        return fast.proofEntry({ claim, classicRoot: g.root, classicNullifier, root: s.public[0], nullifier: s.public[1], classicProof: g.proof, proof: s.proof });
      })); return { pool: i, entries: made, coins: ns.length * p.coins };
    }));
    onStep?.('send'); let block = 0;
    try { for (const { coins: c, ...body } of bodies) { const r = await this.relayer.withdraw(body).catch((e) => this.leftAnyway(e, pick.notes.filter((n) => n.pool === body.pool))); sent.push({ pool: body.pool, coins: c, txHash: r.txHash, state: r.state }); block = Math.max(block, r.block ?? 0); } }
    catch (e) { e.sent = sent; throw e; } finally { await this.scan({ minBlock: block }).catch(() => {}); }   // what already left stays out: the caller says how much
    return { sent, coins, to };
  }
  /** An answer can be lost after the money left: the pool's claims say if it did. */
  async leftAnyway(e, notes) {
    if (!e.noAnswer && e.status < 500) throw e;
    for (let i = 0; i < 10; i++) { await new Promise((ok) => setTimeout(ok, 500)); await this.pools.sync().catch(() => {}); if (notes.every((n) => this.pools.isSpent(this.pools.list[n.pool], n))) return { state: 'paid', txHash: null }; } throw e;
  }
  checkAddress(to) { to = String(to).trim(); need(isAddress(to) && !/^0x0{40}$/.test(to), 'This is not an address'); need(to === to.toLowerCase() || to === '0x' + to.slice(2).toUpperCase() || this.host.checksum(to) === to, 'The address has a typing error'); to = to.toLowerCase(); need(to !== this.pools.contract && to !== this.pools.router && !this.pools.list.some((p) => p.address === to), 'Money sent to this contract would be lost'); return to; }
  /** One note without any relayer: a transaction for the owner's own wallet, which pays the gas and becomes visible as the sender. */
  async withdrawTx(n, to) {
    const ext = { recipient: this.checkAddress(to), relayer: '0x' + '00'.repeat(20), fee: 0n, paymentRef: hex(crypto.getRandomValues(new Uint8Array(32))), destChainId: this.pools.chainId }, p = this.pools.list[n.pool], [g, s] = await this.proveNote(n, ext), proof = bytes(s.proof);
    const data = concat(this.prover.keccak(te.encode('withdraw(uint256,uint256,uint32[9],uint32[9],(address,address,uint256,bytes32,uint256),uint256[8],bytes)')).slice(0, 4), wordUint(g.root), wordUint(g.nullifier), encodeDigest(s.public[0]), encodeDigest(s.public[1]), encodeExt(ext), bytes(g.proof), wordUint(34 * 32), wordUint(proof.length), proof, new Uint8Array((32 - (proof.length % 32)) % 32));
    return { to: p.address, value: 0n, data: hex(data) };
  }

  // -------- coming from the pools before V9

  /**
   * Moves notes found by OldNotes.find into new notes of this key, at most 16 in one transaction, through the relayer. `old`: an OldNotes. Returns
   * { moved, txHashes }. When something fails on the way, what moved before is here and the rest is still in the old pools.
   */
  async moveIn(old, notes, { onProof, onMoved, send = (b) => this.relayer.move(b) } = {}) {
    need(this.pools.router === old.router, 'The contract that moves notes belongs to other pools'); const txHashes = []; let moved = 0;
    for (let i = 0; i < notes.length; i += MAX_MOVE) {
      const part = notes.slice(i, i + MAX_MOVE), coins = part.reduce((s, n) => s + n.pool.amount, 0), lane = await this.take(LANE.WALLET), mine = this.notesFor(lane, coins); need(mine.length <= 24, 'This amount needs more than 24 notes. Deposit it in parts.');
      const body = await old.prove(part, mine.map((n) => ({ classic: n.classic, pq: n.pqCommitment })), (k) => onProof?.(i + k, notes.length)); let r; try { r = await send(body); } catch (e) { if (!e.noAnswer && e.status < 500) throw e; r = null; }
      for (let t = 0; r?.state !== 'moved' && !(await this.pools.allIn(mine.map((n) => this.out(n.pool, n)))); t++) { need(t < 20, 'The relayer did not answer. Look again in a minute: the money is either here or still in the old pools.'); await new Promise((ok) => setTimeout(ok, 500)); }
      moved += coins; txHashes.push(r?.txHash ?? null); await this.scan({ minBlock: r?.block ?? 0 }); onMoved?.(moved);
    }
    return { moved, txHashes };
  }
}
/** What a checker does with the paper behind a proof: { side, price, time, receipt, number, hash, txHash }, or an error that says why not. */
export async function checkProof(pools, paper, code) {
  const { prover, host, chainId, contract } = pools; need(paper && paper.order && typeof paper.order.order === 'string' && ['payer', 'shop'].includes(paper.side), 'This is not a proof of a payment.');
  const price = JSON.parse(paper.order.order).price, hash = hex(P.orderHash(prover, paper.order.order)), o = P.readSignedOrder(prover, paper.order, { hash, price, chainId, contract, denominations: pools.coins, recover: host.recover });
  const payer = paper.side === 'payer', text = payer ? P.payerText({ chainId, contract, reference: paper.reference, code }) : P.shopText({ chainId, contract, orderHash: hash, code });
  need(onetime.verify(prover, { key: payer ? paper.payerKey : o.key, root: paper.root, text, signature: paper.signature, recover: host.recover }), 'This proof was made for another person or is damaged');
  const pay = await pools.paymentOf(o.outputs); need(pay, 'This order is not paid'); need(!payer || (pay.reference === paper.reference && pay.payerKey === paper.payerKey), 'This order was paid by somebody else');
  return { side: paper.side, price: Number(price), time: pay.time, receipt: o.receipt ?? null, hash, txHash: pay.txHash };
}
export function memoryStore() { const m = new Map(); return { get: (k, d) => (m.has(k) ? structuredClone(m.get(k)) : d), set: (k, v) => { m.set(k, structuredClone(v)); return true; } }; }
