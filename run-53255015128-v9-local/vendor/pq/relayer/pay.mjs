// The relayer's side of payments V3 (docs/pq-payments-v3-design.md) on the hybrid pools' fast path.
//
//   putPaper / getPaper   a mailbox for encrypted texts (orders, refund requests), found by a number only the two sides know;
//   putOrder / getOrder   the same for orders in the clear, found by the hash in the QR code (the first version; scripts use it);
//   pay                   checks a buyer's payment completely, keeps its proofs, then sends it;
//   withdraw              notes of one pool to an ordinary address, paid at once from the vault;
//   move                  notes of today's pools into V9 (contracts/LatheonMoveV9.sol): only gas is at stake, no money of the relayer;
//   entry / putEntry      the published proofs: what anyone needs to check or defend a claim;
//   tick                  finishes payments, defends the relayer's claims when they are challenged, takes the vault's
//                         money back after the window. It must run every few minutes: a challenge that nobody
//                         answers within the defence window costs the relayer its stake.
//
// The relayer fronts the money, so it is the relayer that a false payment would rob. Nothing is sent before every
// proof has been checked with the pools' own verifiers and is written to disk. It cannot change a payment: outputs and
// payer key are bound into the proofs.
//
// What it learns: the buyer's and the shop's IP addresses (kept in memory for the limits only), and the sizes of all notes of a
// payment. The price and which outputs are the shop's only from an order left in the clear; the wallet leaves it encrypted. What it writes to disk: orders for a day, and the
// proofs, which are public anyway, until their batch is settled.
//
// Not reviewed, not audited, local dev chain only.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, openSync, writeSync, fsyncSync, closeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import * as sdk from '../sdk/src/index.js';
import { moveCalldata, MAX_MOVE } from '../sdk/src/move.js';
import { bytes, concat, hex, readAddress, readUint, revertReason, wordAddress, wordUint } from '../sdk/src/abi.js';

const { fast, pay: P } = sdk;
const te = new TextEncoder();
const HASH = /^0x[0-9a-f]{64}$/;

/** A refusal the client may see. */
export class Refusal extends Error { constructor(status, message) { super(message); this.status = status; } }
const need = (ok, message, status = 400) => { if (!ok) throw new Refusal(status, message); };

/** One JSON file per key, written whole and flushed before it counts. Keys: letters, digits, '-', '_'. */
export function fileStore(dir) {
  mkdirSync(dir, { recursive: true });
  const file = (k) => { if (!/^[\w-]{1,120}$/.test(k)) throw new Error('bad key'); return path.join(dir, k + '.json'); };
  return {
    get: (k) => { try { return JSON.parse(readFileSync(file(k), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } },
    set: (k, v) => { const f = file(k), fd = openSync(f + '.tmp', 'w', 0o600); try { writeSync(fd, JSON.stringify(v)); fsyncSync(fd); } finally { closeSync(fd); } renameSync(f + '.tmp', f); },
    del: (k) => rmSync(file(k), { force: true }),
    keys: (prefix) => readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith('.json')).map((f) => f.slice(0, -5)),
  };
}

const DEFAULTS = {
  coin: 10n ** 18n,        // one coin in the pools' unit
  maxNotes: 16,            // notes in one payment
  outputsAtOnce: 24,       // 30 fit 32 M gas in pools that hold notes; the first note of an empty pool costs more
  perIpHour: 120, failPerIpHour: 20, ordersPerIpHour: 300, dailyCap: 2000, maxOrders: 5000, maxQueue: 30,
  orderHours: 24, receiptMs: 20000, pollMs: 100,
};

/**
 * `signer`: { address, sendTransaction({ to, data, gas }) -> hash }. `pools`: the pools' addresses in the payment contract's order;
 * they are compared with the contract. `fromBlock`: a block before the first claim of this relayer.
 */
export async function createPayRelayer({ rpc, prover, contract, pools: addresses, signer, store, fromBlock = 0, mover = null, log = () => {}, clock = Date.now, ...options }) {
  const o = { ...DEFAULTS, ...options }, me = signer.address.toLowerCase(), at = contract.toLowerCase();
  const sel = (s) => prover.keccak(te.encode(s)).slice(0, 4);
  const view = async (to, signature, ...args) => bytes(await rpc.request({ method: 'eth_call', params: [{ to, data: hex(concat(sel(signature), ...args)) }, 'latest'] }));
  const chainId = BigInt(await rpc.request({ method: 'eth_chainId', params: [] }));
  if (Number(readUint(await view(at, 'poolCount()'), 0)) !== addresses.length) throw new Error('the payment contract has another number of pools');
  const pools = await Promise.all(addresses.map(async (a, i) => {
    if (readUint(await view(at, 'pools(uint256)', wordUint(i)), 0) !== BigInt(a)) throw new Error(`pool ${i} is not the payment contract's`);
    const p = await fast.FastPool.connect({ rpc, prover, address: a });
    p.index = Number(readUint(await view(p.address, 'relayerIndex(address)', wordAddress(me)), 0));
    if (!p.index) throw new Error(`this relayer is not registered in pool ${i}`);
    if (!readUint(await view(p.address, 'isOperator(uint256,address)', wordUint(p.index), wordAddress(at)), 0)) throw new Error(`the payment contract is not this relayer's operator in pool ${i}`);
    return p;
  }));
  const gate = mover && mover.toLowerCase();   // the contract that moves notes of the pools before
  if (gate) { const to = readAddress(await view(gate, 'router()'), 0); for (const [i, a] of addresses.entries()) if (readUint(await view(to, 'pools(uint256)', wordUint(i)), 0) !== BigInt(a)) throw new Error('the contract that moves notes belongs to other pools'); }
  // The pools count in the smallest unit, an order's price is in whole coins.
  const denominations = pools.map((p) => p.denomination), coins = denominations.map((d) => { if (d % o.coin) throw new Error('a pool\'s note is not a whole number of coins'); return d / o.coin; });

  // ---------------------------------------------------------------- limits, in memory only
  const hits = { pay: new Map(), fail: new Map(), order: new Map() };
  const recent = (kind, ip) => { const now = clock(), m = hits[kind]; if (m.size > 20000) for (const [k, l] of m) if (!l.some((t) => now - t < 3600e3)) m.delete(k); const l = (m.get(ip) ?? []).filter((t) => now - t < 3600e3); m.set(ip, l); return l; };
  let today = [];
  const failed = (ip) => recent('fail', ip).push(clock());

  // ---------------------------------------------------------------- sending, one at a time
  let queue = Promise.resolve(), waiting = 0;
  const serial = (f) => { const r = queue.then(f, f); queue = r.catch(() => {}); return r; };
  const receiptOf = (h) => rpc.request({ method: 'eth_getTransactionReceipt', params: [h] });
  async function mined(h) {
    for (const end = Date.now() + o.receiptMs; ;) {
      const r = await receiptOf(h).catch(() => null); if (r) return r; if (Date.now() >= end) return null;
      await new Promise((ok) => setTimeout(ok, o.pollMs));
    }
  }
  /** The reason a call would be refused with, or null. */
  async function refusal(to, data) {
    try { await rpc.request({ method: 'eth_call', params: [{ from: me, to, data }, 'latest'] }); return null; }
    catch (e) { const why = e.data && revertReason(e.data); if (why) return why; if (e.data || /revert/i.test(e.message)) return 'The chain refuses this payment.'; throw e; }   // no answer is not a refusal
  }
  async function send(to, data) {
    const est = BigInt(await rpc.request({ method: 'eth_estimateGas', params: [{ from: me, to, data }] }));
    const hash = await signer.sendTransaction({ to, data, gas: (est * 12n) / 10n });
    return { hash, receipt: await mined(hash) };
  }

  // ---------------------------------------------------------------- orders
  const orderKey = (h) => 'order-' + h.slice(2);
  let orders = store.keys('order-').length;
  function putOrder(body, ip = '') {
    need(recent('order', ip).length < o.ordersPerIpHour, 'Too many orders from one address. Try later.', 429);
    need(body && typeof body.order === 'string' && body.order.length <= 16000, 'Not an order.');
    need(typeof body.root === 'string' && HASH.test(body.root) && typeof body.signature === 'string' && body.signature.length === 2 + 2 * sdk.onetime.SIG_BYTES && /^0x[0-9a-f]+$/.test(body.signature), 'The order is not signed.');
    const hash = hex(P.orderHash(prover, body.order));
    try { const price = JSON.parse(body.order).price; P.readOrder(prover, body.order, { hash, price, chainId, contract: at, denominations: coins }); } catch (e) { throw new Refusal(400, e.message); }
    if (!store.get(orderKey(hash))) {
      need(orders < o.maxOrders, 'The mailbox is full. Try later.', 503);
      store.set(orderKey(hash), { until: clock() + o.orderHours * 3600e3, order: body.order, root: body.root, signature: body.signature }); orders++;
      recent('order', ip).push(clock());
    }
    return { hash };
  }
  function getOrder(hash) {
    const x = HASH.test(hash) && store.get(orderKey(hash)); need(x && x.until > clock(), 'No such order.', 404);
    return { order: x.order, root: x.root, signature: x.signature };
  }

  // ---------------------------------------------------------------- papers: encrypted, the relayer cannot read them
  let papers = store.keys('paper-').length;
  function putPaper(body, ip = '') {
    need(recent('order', ip).length < o.ordersPerIpHour, 'Too many orders from one address. Try later.', 429);
    need(body && typeof body.id === 'string' && HASH.test(body.id) && typeof body.data === 'string' && body.data.length >= 40 && body.data.length <= 30000 && /^[\w-]+$/.test(body.data), 'Not a paper.');
    const key = 'paper-' + body.id.slice(2), old = store.get(key); need(!old || old.data === body.data, 'This number is taken.', 409);
    if (!old) { need(papers < o.maxOrders, 'The mailbox is full. Try later.', 503); store.set(key, { until: clock() + o.orderHours * 3600e3, data: body.data }); papers++; recent('order', ip).push(clock()); }
    return { id: body.id };
  }
  function getPaper(id) { const x = HASH.test(id) && store.get('paper-' + id.slice(2)); need(x && x.until > clock(), 'No such order.', 404); return { data: x.data }; }

  // ---------------------------------------------------------------- proofs, published
  const entryKey = (claim) => 'claim-' + fast.claimId(prover, claim).slice(2);
  const entry = (id) => { const x = HASH.test(id) && store.get('claim-' + id.slice(2)); need(x, 'No such claim.', 404); return x; };
  const findEntry = async (claim) => store.get(entryKey(claim));

  // ---------------------------------------------------------------- a payment
  const outputState = async (h) => Number(readUint(await view(at, 'outputState(bytes32)', h), 0));
  const busy = new Set();   // outputs and nullifier keys of payments being sent

  /** Everything that can be wrong with a payment, before any money moves. */
  async function check(body) {
    need(body && Array.isArray(body.claims) && Array.isArray(body.entries) && Array.isArray(body.outputs) && typeof body.payerKey === 'string' && HASH.test(body.payerKey), 'Not a payment.');
    need(body.claims.length >= 1 && body.claims.length <= o.maxNotes && body.entries.length === body.claims.length, `Between 1 and ${o.maxNotes} notes, each with its proofs.`);
    need(body.outputs.length >= 1 && body.outputs.length <= P.MAX_OUTPUTS, 'Between 1 and 64 outputs.');
    let outputs, claims;
    try {
      outputs = body.outputs.map((x) => { const b = bytes(x); P.decodeOutput(b); return b; });
      claims = body.claims.map((c) => { const claim = bytes(c.claim); return { pool: c.pool, claim, ...fast.decodeClaim(claim) }; });
    } catch { throw new Refusal(400, 'Not a payment.'); }
    need([...claims, ...outputs.map((x) => ({ pool: x[0] }))].every((x) => Number.isInteger(x.pool) && pools[x.pool]), 'Unknown pool.');
    const reference = hex(P.paymentReference(prover, { chainId, contract: at, outputsHash: P.outputsHash(prover, outputs), payerKey: body.payerKey }));
    claims.forEach((c, i) => {
      need(!i || claims[i - 1].pool <= c.pool, 'The notes must be sorted by pool.');
      need(c.recipient === at && c.feeUnits === 0 && c.relayerIndex === pools[c.pool].index, 'The proofs are for another relayer or contract.');
      need(c.reference === reference, 'The proofs are for another payment.');
    });
    const sum = (l) => l.reduce((s, x) => s + denominations[x], 0n);
    need(sum(claims.map((c) => c.pool)) === sum(outputs.map((x) => x[0])), 'The outputs do not add up to the notes.');
    // No output may be known already, in the contract or in its pool. The contract cannot check this for the outputs that
    // wait for the second transaction, because it sees only their hashes.
    const parts = outputs.map((x) => P.decodeOutput(x)), names = parts.flatMap((x) => [`${x.pool}:c${x.classic}`, `${x.pool}:q${x.pq.join()}`]);
    need(new Set(names).size === names.length, 'An output is listed twice.');
    const used = await Promise.all(parts.map(async (x, i) => {
      const at2 = pools[x.pool].address, [s, c, q] = await Promise.all([outputState(prover.keccak(outputs[i])), view(at2, 'classicCommitmentInPool(uint256)', wordUint(x.classic)), view(at2, 'commitmentInPool(uint32[9])', ...x.pq.map((v) => wordUint(v)))]);
      return s !== 0 || readUint(c, 0) !== 0n || readUint(q, 0) !== 0n;
    }));
    need(!used.some(Boolean), 'This order is already paid.', 422);
    // Every proof, exactly as the pool's `defend` would check it.
    const modes = await Promise.all([...new Set(claims.map((c) => c.pool))].map(async (i) => [i, (await pools[i].verifiers()).mode])), modeOf = new Map(modes);
    const results = await Promise.all(claims.map((c, i) => pools[c.pool].checkEntry(c.claim, body.entries[i], modeOf.get(c.pool)).catch((e) => ({ ok: false, reason: 'unreadable proof', e }))));
    const wrong = results.find((r) => !r.ok); need(!wrong, wrong && `A proof is not valid: ${wrong.reason}.`, 422);
    const now = Math.min(o.outputsAtOnce, outputs.length), data = P.payCalldata(prover, { claims, outputs, now, payerKey: body.payerKey });
    const why = await refusal(at, data); need(!why, why, /vault|stake/i.test(why ?? '') ? 503 : 422);
    const entries = claims.map((c, i) => fast.proofEntry({ ...body.entries[i], claim: c.claim }));
    return { reference, claims, entries, outputs, now, data, locks: [...names, ...claims.flatMap((c) => [`${c.pool}:n${hex(c.pqKey)}`, `${c.pool}:m${hex(c.classicKey)}`])] };
  }

  /** Puts what is left of a payment into the pools. True when nothing is left. */
  async function complete(outputs) {
    const states = await Promise.all(outputs.map((x) => outputState(prover.keccak(x)))), left = outputs.filter((_, i) => states[i] === P.OUTPUT_STATE.WAITING);
    for (let i = 0; i < left.length; i += o.outputsAtOnce) {
      const { hash, receipt } = await send(at, P.completeCalldata(prover, left.slice(i, i + o.outputsAtOnce)));
      if (receipt?.status !== '0x1') return false; log('completed ' + hash);
    }
    return true;
  }

  const paying = new Map();   // reference -> the running or finished answer, so the same request twice is one payment
  async function pay(body, ip = '') {
    need(recent('fail', ip).length < o.failPerIpHour, 'Too many refused payments from one address. Try later.', 429);
    need(recent('pay', ip).length < o.perIpHour, 'Too many payments from one address. Try later.', 429);
    today = today.filter((t) => clock() - t < 86400e3); need(today.length < o.dailyCap, 'The relayer reached its daily limit. Try tomorrow.', 429);
    need(waiting < o.maxQueue, 'The relayer is busy. Try again in a minute.', 503);
    const key = hex(prover.keccak(te.encode(JSON.stringify([body?.claims, body?.outputs, body?.payerKey]))));
    if (paying.has(key)) return paying.get(key);
    waiting++;
    const run = (async () => {
      let x; try { x = await check(body); } catch (e) { if (e instanceof Refusal && e.status < 500) failed(ip); throw e; }
      need(!x.locks.some((l) => busy.has(l)), 'This order or note is already being paid.', 409);
      x.locks.forEach((l) => busy.add(l)); recent('pay', ip).push(clock()); today.push(clock());
      try {
        // Proofs first, then the list of what must be finished, then the money.
        const job = 'job-' + x.reference.slice(2), keys = x.entries.map((e) => entryKey(e.claim)), had = new Set([job, ...keys].filter((k) => store.get(k))), drop = () => [job, ...keys].forEach((k) => { if (!had.has(k)) store.del(k); });   // what an earlier request left may belong to a claim that stands
        x.entries.forEach((e, i) => store.set(keys[i], e));
        store.set(job, { time: clock(), outputs: x.outputs.map(hex), claims: keys });
        const sent = await serial(async () => {
          const again = await refusal(at, x.data); if (again) { drop(); throw new Refusal(422, again); }   // spent meanwhile
          return send(at, x.data);
        }).catch(async (e) => {   // an answer lost on the way: the payment may be on the chain all the same
          if (e instanceof Refusal) throw e;
          for (let i = 0; i < 10; i++) { if (await outputState(prover.keccak(x.outputs[0])).catch(() => 0)) return null; await new Promise((ok) => setTimeout(ok, o.pollMs)); }
          throw e;
        });
        if (!sent) return { reference: x.reference, state: 'finishing' };
        const { hash, receipt } = sent;
        if (!receipt) return { reference: x.reference, txHash: hash, state: 'sent' };
        if (receipt.status !== '0x1') { drop(); failed(ip); throw new Refusal(422, 'The payment failed on chain. Nothing was paid.'); }
        log('paid ' + hash);
        const all = x.now === x.outputs.length || await serial(() => complete(x.outputs)).catch(() => false);
        if (all) store.del(job);
        return { reference: x.reference, txHash: hash, block: Number(receipt.blockNumber), state: all ? 'paid' : 'finishing' };
      } finally { x.locks.forEach((l) => busy.delete(l)); }
    })().finally(() => { waiting--; });
    paying.set(key, run); run.then(() => setTimeout(() => paying.delete(key), 600e3).unref?.(), () => paying.delete(key));
    return run;
  }

  // ---------------------------------------------------------------- out of the pools, and in from the pools before
  /** What `pay`, `withdraw` and `move` have in common: limits, one answer for the same request, refusals counted. */
  function once(kind, body, ip, f) {
    need(recent('fail', ip).length < o.failPerIpHour, 'Too many refused payments from one address. Try later.', 429);
    need(recent('pay', ip).length < o.perIpHour, 'Too many payments from one address. Try later.', 429);
    today = today.filter((t) => clock() - t < 86400e3); need(today.length < o.dailyCap, 'The relayer reached its daily limit. Try tomorrow.', 429);
    need(waiting < o.maxQueue, 'The relayer is busy. Try again in a minute.', 503);
    const key = createHash('sha256').update(kind + JSON.stringify(body ?? null)).digest('hex'); if (paying.has(key)) return paying.get(key);
    waiting++; const run = f().catch((e) => { if (e instanceof Refusal && e.status < 500) failed(ip); throw e; }).finally(() => { waiting--; });
    paying.set(key, run); run.then(() => setTimeout(() => paying.delete(key), 600e3).unref?.(), () => paying.delete(key)); return run;
  }
  const count = (ip) => { recent('pay', ip).push(clock()); today.push(clock()); };

  /** { pool, entries }: claims on notes of one pool, each with both proofs. The vault pays their recipients at once. */
  const withdraw = async (body, ip = '') => once('withdraw', body, ip, async () => {
    need(body && Number.isInteger(body.pool) && pools[body.pool] && Array.isArray(body.entries) && body.entries.length >= 1 && body.entries.length <= o.maxNotes, `Between 1 and ${o.maxNotes} notes of one pool.`);
    const p = pools[body.pool]; let claims; try { claims = body.entries.map((e) => { const claim = bytes(e.claim); return { claim, ...fast.decodeClaim(claim) }; }); } catch { throw new Refusal(400, 'Not a withdrawal.'); }
    for (const c of claims) { need(c.feeUnits === 0 && c.relayerIndex === p.index, 'The proofs are for another relayer or contract.'); need(c.recipient !== at && c.recipient !== gate && !pools.some((x) => x.address === c.recipient), 'This is not a withdrawal.'); }   // the proofs of a payment must not pay the payment contract outside a payment
    const mode = (await p.verifiers()).mode, results = await Promise.all(claims.map((c, i) => p.checkEntry(c.claim, body.entries[i], mode).catch(() => ({ ok: false, reason: 'unreadable proof' })))), wrong = results.find((r) => !r.ok); need(!wrong, wrong && `A proof is not valid: ${wrong.reason}.`, 422);
    const data = fast.calldata.claimBatch(prover, concat(...claims.map((c) => c.claim)), true), why = await refusal(p.address, data); need(!why, why, /vault|stake/i.test(why ?? '') ? 503 : 422);
    const locks = claims.flatMap((c) => [`${body.pool}:n${hex(c.pqKey)}`, `${body.pool}:m${hex(c.classicKey)}`]); need(!locks.some((l) => busy.has(l)), 'This order or note is already being paid.', 409); locks.forEach((l) => busy.add(l)); count(ip);
    try {
      const entries = claims.map((c, i) => fast.proofEntry({ ...body.entries[i], claim: c.claim })), keys = entries.map((e) => entryKey(e.claim)), had = new Set(keys.filter((k) => store.get(k))), drop = () => keys.forEach((k) => { if (!had.has(k)) store.del(k); }); entries.forEach((e, i) => store.set(keys[i], e));   // the proofs first: without them a claim cannot be defended
      const { hash, receipt } = await serial(async () => { const again = await refusal(p.address, data); if (again) { drop(); throw new Refusal(422, again); } return send(p.address, data); });
      if (!receipt) return { txHash: hash, state: 'sent' }; if (receipt.status !== '0x1') { drop(); throw new Refusal(422, 'The payment failed on chain. Nothing was paid.'); }
      log('withdrawn ' + hash); return { txHash: hash, block: Number(receipt.blockNumber), state: 'paid' };
    } finally { locks.forEach((l) => busy.delete(l)); }
  });

  /** { notes: [{ pool, proof, root, nullifierHash }], total, outs: [{ classic, pq }] }. The contract checks everything; a refusal costs nothing, because it is asked first. */
  const move = async (body, ip = '') => once('move', body, ip, async () => {
    need(gate, 'This relayer does not move notes.', 404); let data, locks;
    try { if (body.notes.length < 1 || body.notes.length > MAX_MOVE || body.outs.length < 1 || body.outs.length > o.outputsAtOnce || body.outs.some((x) => x.pq.length !== 9)) throw new Error(); data = moveCalldata(prover, body); locks = body.notes.map((n) => `old:${BigInt(n.nullifierHash)}`); } catch { throw new Refusal(400, 'Not a move.'); }
    const why = await refusal(gate, data); need(!why, why, 422); need(!locks.some((l) => busy.has(l)), 'This order or note is already being paid.', 409); locks.forEach((l) => busy.add(l)); count(ip);
    try {
      const { hash, receipt } = await serial(async () => { const again = await refusal(gate, data); if (again) throw new Refusal(422, again); return send(gate, data); });
      if (!receipt) return { txHash: hash, state: 'sent' }; need(receipt.status === '0x1', 'The payment failed on chain. Nothing was paid.', 422); log('moved ' + hash); return { txHash: hash, block: Number(receipt.blockNumber), state: 'moved' };
    } finally { locks.forEach((l) => busy.delete(l)); }
  });

  // ---------------------------------------------------------------- what has to be done later
  let ticking = null;
  const tick = () => (ticking ??= work().finally(() => { ticking = null; }));
  async function work() {
    const done = [], now = clock();
    for (const k of store.keys('order-')) { const x = store.get(k); if (x && x.until <= now) { store.del(k); orders--; } }
    for (const k of store.keys('paper-')) { const x = store.get(k); if (x && x.until <= now) { store.del(k); papers--; } }
    // Payments whose answer was lost or whose second transaction did not go through.
    for (const k of store.keys('job-')) {
      const j = store.get(k); if (!j) continue;
      try {
        const outputs = j.outputs.map((x) => bytes(x)), first = await outputState(prover.keccak(outputs[0]));
        if (first === P.OUTPUT_STATE.UNKNOWN) { if (now - j.time > 3600e3) { store.del(k); j.claims.forEach((c) => store.del(c)); } continue; }   // never arrived
        if (await serial(() => complete(outputs))) { store.del(k); done.push('completed'); }
      } catch (e) { log('not finished yet: ' + e.message); }
    }
    // This relayer's batches: defend, finalize. A challenge comes first, whatever else is waiting.
    const head = Number(await rpc.request({ method: 'eth_blockNumber', params: [] })), block = await rpc.request({ method: 'eth_getBlockByNumber', params: ['latest', false] }), chainNow = Math.max(Number(block.timestamp), Math.floor(now / 1000));
    for (const [i, p] of pools.entries()) {
      const key = 'pool-' + i, s = store.get(key) ?? { next: fromBlock, open: [] };
      if (s.next <= head) { for (const b of await p.batches(s.next, head)) if (b.relayer === p.index) s.open.push({ batch: b.batch, claims: b.claims }); s.next = head + 1; store.set(key, s); }
      const actions = [];
      for (const ev of s.open) {
        const b = await p.batch(ev.batch); if (!b.open && chainNow < b.time + p.window) continue;   // nobody objects and it is not due yet
        for (const a of await p.plan(ev, { findEntry, now: chainNow, graceSeconds: Infinity })) if (a.action === 'defend' || a.action === 'finalize') actions.push({ ...a, ev });
      }
      for (const a of actions.sort((x, y) => (x.action > y.action) - (x.action < y.action))) {   // 'defend' before 'finalize'
        try { const { hash, receipt } = await serial(() => send(p.address, a.data)); if (receipt?.status === '0x1') { done.push(a.action); log(`${a.action} batch ${a.ev.batch} of pool ${i}: ${hash}`); } }
        catch (e) { log(`${a.action} batch ${a.ev.batch} of pool ${i} failed: ${e.message}`); }
      }
      const left = [];
      for (const ev of s.open) if ((await p.batch(ev.batch)).done) for (const c of fast.splitClaims(ev.claims)) store.del(entryKey(c)); else left.push(ev);
      if (left.length !== s.open.length) store.set(key, { ...s, open: left });
    }
    return done;
  }

  async function status() {
    const per = await Promise.all(pools.map(async (p) => { const r = await view(p.address, 'relayer(uint256)', wordUint(p.index)); return { address: p.address, denomination: String(p.denomination), coins: String(p.denomination / o.coin), relayerIndex: p.index, vault: String(readUint(r, 3)), stake: String(readUint(r, 1)), locked: String(readUint(r, 2)) }; }));
    return { chainId: String(chainId), contract: at, mover: gate, address: me, maxNotes: o.maxNotes, pools: per, toFinish: store.keys('job-').length };
  }
  return { putPaper, getPaper, putOrder, getOrder, pay, withdraw, move, entry, tick, status };
}

/** The HTTP side. `ipOf(req)`: behind a proxy, read the proxy's header, never a client's. */
export function handler(relayer, { ipOf = (req) => req.socket.remoteAddress, cors = '*', maxBody = 2_300_000, log = () => {} } = {}) {
  return async (req, res) => {
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': cors, 'access-control-allow-headers': 'content-type', 'cache-control': 'no-store' }); res.end(status === 204 ? undefined : JSON.stringify(body)); };
    try {
      if (req.method === 'OPTIONS') return reply(204);
      const url = req.url.split('?')[0], m = /^\/(orders|claims|papers)\/(0x[0-9a-f]{64})(?:\.json)?$/.exec(url);
      if (req.method === 'GET' && url === '/status') return reply(200, await relayer.status());
      if (req.method === 'GET' && m) return reply(200, m[1] === 'orders' ? relayer.getOrder(m[2]) : m[1] === 'papers' ? relayer.getPaper(m[2]) : relayer.entry(m[2]));
      if (req.method !== 'POST' || !['/orders', '/papers', '/pay', '/withdraw', '/move'].includes(url)) return reply(404, { error: 'Not found.' });
      let size = 0; const parts = [], max = url === '/orders' ? 24_000 : url === '/papers' ? 31_000 : url === '/move' ? 60_000 : maxBody;
      for await (const c of req) { size += c.length; if (size > max) return reply(413, { error: 'The request is too large.' }); parts.push(c); }
      let body; try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { return reply(400, { error: 'Not JSON.' }); }
      return reply(200, url === '/orders' ? relayer.putOrder(body, ipOf(req)) : url === '/papers' ? relayer.putPaper(body, ipOf(req)) : await relayer[url.slice(1)](body, ipOf(req)));
    } catch (e) {
      if (e instanceof Refusal) return reply(e.status, { error: e.message });
      log('error: ' + e.message); return reply(503, { error: 'The relayer has trouble with its node. Try again.' });
    }
  };
}
