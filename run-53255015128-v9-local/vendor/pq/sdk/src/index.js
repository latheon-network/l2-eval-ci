// Latheon post-quantum SDK (stage 3): notes, the pool's Poseidon2 tree, deposits, withdrawals with Plonky3
// proofs made locally, the relayer, disclosures. ES module, no dependencies; browser and Node 22.
// Not reviewed, not audited, not deployed, not for real funds. Contracts: pq/pool. Prover: pq/latheon-pq.
import { loadProver, Prover, P, D, DEPTH, TAG, STATEMENT, checkDigest } from './wasm.js';
import {
  bytes, concat, encodeDigest, encodeExt, hex, isAddress, readDigest, readUint, revertReason, wordAddress,
  wordUint,
} from './abi.js';
import { devKeySigner, walletSigner } from './signer.js';

export { loadProver, Prover, P, D, DEPTH, TAG, STATEMENT, devKeySigner, walletSigner, hex, bytes };
export const VERSION = '0.1.0-pq';
/** Path C of the hybrid pool, off chain: claims, proof files, watcher (src/fast.js). */
export * as fast from './fast.js';
export * as pay from './pay.js';
export { planJoins } from './join.js';
export * as onetime from './onetime.js';
const ZERO_ADDRESS = '0x' + '00'.repeat(20);
const ZERO32 = '0x' + '00'.repeat(32);
const MAX_PROOF = 80 * 1024;

// ---------------------------------------------------------------- RPC

/** A JSON-RPC endpoint as an EIP-1193-style provider ({ request({ method, params }) }). */
export function httpProvider(url, { fetch: f = globalThis.fetch } = {}) {
  let id = 0;
  return {
    url,
    async request({ method, params = [] }) {
      const res = await f(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      });
      if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
      const j = await res.json();
      if (j.error) {
        const e = new Error(`${method}: ${j.error.message}`);
        e.data = j.error.data;
        e.reason = revertReason(j.error.data);
        throw e;
      }
      return j.result;
    },
  };
}

export async function waitForReceipt(rpc, hash, { timeoutMs = 120000, pollMs = 250 } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = await rpc.request({ method: 'eth_getTransactionReceipt', params: [hash] });
    if (r) return r;
    await new Promise((ok) => setTimeout(ok, pollMs));
  }
  throw new Error(`no receipt for ${hash} after ${timeoutMs} ms`);
}

// ---------------------------------------------------------------- field values

/** A uniformly random digest (nine values below p) from crypto.getRandomValues. */
export function randomDigest() {
  const out = [];
  while (out.length < D) {
    const [x] = crypto.getRandomValues(new Uint32Array(1));
    const v = x & 0x7fffffff;
    if (v < P) out.push(v);
  }
  return out;
}

const sameDigest = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const digestHex = (d) => d.map((x) => x.toString(16).padStart(8, '0')).join('');
function digestFromHex(h) {
  const d = [];
  for (let i = 0; i < D; i++) d.push(parseInt(h.slice(8 * i, 8 * i + 8), 16));
  checkDigest(d);
  return d;
}

// ---------------------------------------------------------------- notes

/**
 * A note: the two keys of one deposit in one pool. Whoever has the note can withdraw it (spendKey) and see
 * it (viewKey). Text form: lpq1-<chainId>-<pool>-<spendKey><viewKey>-<check>, with a 4-byte keccak checksum
 * against typing errors (not a secret, not a signature).
 */
export function noteToString(prover, note) {
  const body = `lpq1-${note.chainId}-${note.pool.toLowerCase()}-${digestHex(note.spend)}${digestHex(note.view)}`;
  return `${body}-${hex(prover.keccak(new TextEncoder().encode(body)).slice(0, 4)).slice(2)}`;
}

export function noteFromString(prover, text) {
  const m = /^lpq1-(\d{1,20})-(0x[0-9a-f]{40})-([0-9a-f]{144})-([0-9a-f]{8})$/.exec(String(text).trim());
  if (!m) throw new Error('not a post-quantum Latheon note');
  const body = `lpq1-${m[1]}-${m[2]}-${m[3]}`;
  const check = hex(prover.keccak(new TextEncoder().encode(body)).slice(0, 4)).slice(2);
  if (check !== m[4]) throw new Error('note checksum does not match (typing error?)');
  return { chainId: BigInt(m[1]), pool: m[2], spend: digestFromHex(m[3].slice(0, 72)), view: digestFromHex(m[3].slice(72)) };
}

export const commitmentOf = (prover, note) => prover.hash(TAG.COMMIT, note.spend, note.view);
export const nullifierOf = (prover, note, ctx) => prover.hash(TAG.NULL, prover.hash(TAG.NK, note.spend, note.view), ctx);
export const disclosureTagOf = (prover, note, nonce) => prover.hash(TAG.DISC, note.view, nonce);

// ---------------------------------------------------------------- master keys

/**
 * A master key stands for all the notes a wallet makes on one chain, so that one saved line is enough to find
 * them again (as V8's latheon-master keys). Note i has
 *   spendKey = H(KEY, master, limbs(keccak256(abi.encode("latheon.pq.note", chainId, i, 1))))
 *   viewKey  = H(KEY, master, limbs(keccak256(abi.encode("latheon.pq.note", chainId, i, 2))))
 * (pq/latheon-pq/src/keys.rs). The pool and the circuits see an ordinary note. Text form:
 * lpqm1-<chainId>-<master>-<check>, with the same 4-byte checksum as notes. Whoever has it can spend every note.
 */
export const MASTER_GAP = 20; // indices in a row without a deposit after which a scan stops
export const MASTER_MAX = 1 << 16; // highest index a scan looks at
const NOTE_TAG = new TextEncoder().encode('latheon.pq.note');

export function newMasterKey(chainId) {
  return { chainId: BigInt(chainId), master: randomDigest() };
}

function checksum(prover, body) {
  return hex(prover.keccak(new TextEncoder().encode(body)).slice(0, 4)).slice(2);
}

export function masterKeyToString(prover, mk) {
  checkDigest(mk.master, 'master key');
  const body = `lpqm1-${BigInt(mk.chainId)}-${digestHex(mk.master)}`;
  return `${body}-${checksum(prover, body)}`;
}

export function masterKeyFromString(prover, text) {
  const t = String(text).trim();
  if (t.startsWith('lpq1-')) throw new Error('this is a single note, not a master key');
  const m = /^lpqm1-(\d{1,20})-([0-9a-f]{72})-([0-9a-f]{8})$/.exec(t);
  if (!m) throw new Error('not a post-quantum Latheon master key');
  if (checksum(prover, `lpqm1-${m[1]}-${m[2]}`) !== m[3]) throw new Error('master key checksum does not match (typing error?)');
  return { chainId: BigInt(m[1]), master: digestFromHex(m[2]) };
}

/** limbs(keccak256(abi.encode("latheon.pq.note", chainId, index, role))). */
export function noteKeyInput(prover, chainId, index, role) {
  const s = new Uint8Array(32);
  s.set(NOTE_TAG);
  return prover.keccakLimbs(concat(wordUint(0x80), wordUint(chainId), wordUint(index), wordUint(role), wordUint(NOTE_TAG.length), s));
}

/** The note number `index` of a master key, for `pool` (an address on the master key's chain). */
export function noteFromMaster(prover, mk, pool, index) {
  if (!Number.isInteger(index) || index < 0 || index >= 2 ** 32) throw new Error('note index out of range');
  if (!isAddress(pool)) throw new Error('pool address');
  const chainId = BigInt(mk.chainId);
  return {
    chainId,
    pool: pool.toLowerCase(),
    spend: prover.hash(TAG.KEY, mk.master, noteKeyInput(prover, chainId, index, 1)),
    view: prover.hash(TAG.KEY, mk.master, noteKeyInput(prover, chainId, index, 2)),
    index,
  };
}

/**
 * Finds the notes of a master key in `pools` (connected PqPool objects on its chain): each pool's tree is
 * synced and checked against the pool first, then indices 0, 1, 2, ... are looked up until `gap` indices in a
 * row have no deposit in any pool. Returns { notes: [{ index, pool, leafIndex, spent, note }], nextIndex }.
 * Use `nextIndex` for the next deposit: an index already used in one pool must not be used in another.
 */
export async function findNotes(prover, mk, pools, { gap = MASTER_GAP, max = MASTER_MAX } = {}) {
  if (!Array.isArray(pools) || pools.length === 0) throw new Error('no pools to search');
  const leaves = [];
  for (const pool of pools) {
    if (pool.chainId !== BigInt(mk.chainId)) throw new Error(`pool ${pool.address} is on chain ${pool.chainId}, the master key is for chain ${mk.chainId}`);
    const tree = await pool.sync();
    leaves.push(new Map(tree.levels[0].map((leaf, i) => [digestHex(leaf), i])));
  }
  const notes = [];
  let last = -1;
  for (let i = 0; i < max && i - last <= gap; i++) {
    const probe = noteFromMaster(prover, mk, pools[0].address, i);
    const c = digestHex(commitmentOf(prover, probe));
    for (let k = 0; k < pools.length; k++) {
      const leafIndex = leaves[k].get(c);
      if (leafIndex === undefined) continue;
      const note = { ...probe, pool: pools[k].address };
      const spent = !!(await pools[k].callUint('isSpent(uint32[9])', [encodeDigest(nullifierOf(prover, note, pools[k].ctx))]));
      notes.push({ index: i, pool: pools[k].address, leafIndex, spent, note });
      last = i;
    }
  }
  return { notes, nextIndex: last + 1 };
}

// ---------------------------------------------------------------- encodings shared with the pool

/** The pool's ctx: limbs(keccak256(abi.encode("latheon.pq.ctx", chainId, pool))). */
export function ctxOf(prover, chainId, pool) {
  const tag = new TextEncoder().encode('latheon.pq.ctx');
  const s = new Uint8Array(32);
  s.set(tag);
  return prover.keccakLimbs(concat(wordUint(0x60), wordUint(chainId), wordAddress(pool), wordUint(tag.length), s));
}

export function normalizeExt(ext, chainId) {
  const x = {
    recipient: ext.recipient,
    relayer: ext.relayer ?? ZERO_ADDRESS,
    fee: BigInt(ext.fee ?? 0),
    paymentRef: ext.paymentRef ?? ZERO32,
    destChainId: BigInt(ext.destChainId ?? chainId),
  };
  if (!isAddress(x.recipient) || x.recipient.toLowerCase() === ZERO_ADDRESS) throw new Error('recipient must be a non-zero address');
  if (!isAddress(x.relayer)) throw new Error('relayer must be an address');
  if (x.fee < 0n) throw new Error('negative fee');
  if (x.fee > 0n && x.relayer.toLowerCase() === ZERO_ADDRESS) throw new Error('a fee needs a relayer');
  return x;
}

export const extDataHashOf = (prover, ext) => prover.keccakLimbs(encodeExt(ext));

export function selector(prover, signature) {
  return prover.keccak(new TextEncoder().encode(signature)).slice(0, 4);
}

// ---------------------------------------------------------------- the tree

/** The pool's tree of depth 20 (Poseidon2, tag NODE), rebuilt from the leaves in order. */
export class Tree {
  constructor(prover, leaves = []) {
    this.prover = prover;
    this.zeros = [Array(D).fill(0)];
    for (let l = 0; l < DEPTH; l++) this.zeros.push(prover.hash(TAG.NODE, this.zeros[l], this.zeros[l]));
    this.levels = [[]];
    for (let l = 1; l <= DEPTH; l++) this.levels.push([]);
    for (const leaf of leaves) this.insert(leaf);
  }
  get size() {
    return this.levels[0].length;
  }
  insert(leaf) {
    checkDigest(leaf, 'leaf');
    if (this.size >= 2 ** DEPTH) throw new Error('tree is full');
    let i = this.size;
    this.levels[0].push(leaf);
    for (let l = 0; l < DEPTH; l++, i >>= 1) {
      const left = this.levels[l][i & ~1];
      const right = this.levels[l][i | 1] ?? this.zeros[l];
      this.levels[l + 1][i >> 1] = this.prover.hash(TAG.NODE, left, right);
    }
  }
  root() {
    return this.levels[DEPTH][0] ?? this.zeros[DEPTH];
  }
  indexOf(leaf) {
    return this.levels[0].findIndex((x) => sameDigest(x, leaf));
  }
  path(index) {
    if (index < 0 || index >= this.size) throw new Error('no such leaf');
    const path = [];
    for (let l = 0, i = index; l < DEPTH; l++, i >>= 1) path.push(this.levels[l][i ^ 1] ?? this.zeros[l]);
    return path;
  }
}

// ---------------------------------------------------------------- the pool

export class PqPool {
  /**
   * Reads the pool's parameters and checks that its ctx is the one this SDK computes for (chainId, address):
   * a proof made here is then bound to this pool on this chain.
   */
  static async connect({ rpc, prover, address, deployBlock = 0 }) {
    if (!isAddress(address)) throw new Error('pool address');
    const p = new PqPool(rpc, prover, address.toLowerCase(), BigInt(deployBlock));
    p.chainId = BigInt(await rpc.request({ method: 'eth_chainId', params: [] }));
    const deployChain = await p.callUint('deployChainId()');
    if (deployChain !== p.chainId) throw new Error(`pool was deployed for chain ${deployChain}, RPC is chain ${p.chainId}`);
    p.denomination = await p.callUint('denomination()');
    p.ctx = ctxOf(prover, p.chainId, p.address);
    const onChain = readDigest(await p.call('ctx()'), 0);
    if (!sameDigest(onChain, p.ctx)) throw new Error('the pool reports another ctx than this SDK computes');
    return p;
  }

  constructor(rpc, prover, address, deployBlock) {
    Object.assign(this, { rpc, prover, address, deployBlock, tree: null, synced: null });
    this.topicDeposit = hex(prover.keccak(new TextEncoder().encode('Deposit(uint32[9],uint32,uint256)')));
  }

  data(signature, ...args) {
    return hex(concat(selector(this.prover, signature), ...args));
  }

  async call(signature, args = [], { block = 'latest', from } = {}) {
    const q = { to: this.address, data: this.data(signature, ...args) };
    if (from) q.from = from;
    return bytes(await this.rpc.request({ method: 'eth_call', params: [q, block] }));
  }

  async callUint(signature, args, opts) {
    return readUint(await this.call(signature, args, opts), 0);
  }

  // -------- notes and deposits

  newNote() {
    return { chainId: this.chainId, pool: this.address, spend: randomDigest(), view: randomDigest() };
  }

  checkNote(note) {
    if (note.chainId !== this.chainId || note.pool.toLowerCase() !== this.address) throw new Error('this note belongs to another pool or chain');
  }

  depositTx(note) {
    this.checkNote(note);
    return { to: this.address, data: this.data('deposit(uint32[9])', encodeDigest(commitmentOf(this.prover, note))), value: this.denomination };
  }

  /** Sends the deposit and returns { hash, receipt, leafIndex }. Refuses a note whose commitment the pool already holds. */
  async deposit(note, signer, { gas } = {}) {
    const c = commitmentOf(this.prover, note);
    if (await this.callUint('commitmentInPool(uint32[9])', [encodeDigest(c)])) throw new Error('this note is already in the pool');
    if (await this.callUint('depositsPaused()')) throw new Error('deposits are paused in this pool');
    const hash = await signer.sendTransaction({ ...this.depositTx(note), gas });
    const receipt = await waitForReceipt(this.rpc, hash);
    if (receipt.status !== '0x1') throw new Error(`deposit failed: ${hash}`);
    const log = receipt.logs.find((l) => l.address.toLowerCase() === this.address && l.topics[0] === this.topicDeposit);
    const leafIndex = log ? Number(readUint(bytes(log.data), D)) : null;
    return { hash, receipt, leafIndex };
  }

  // -------- the tree, from the pool's own events

  async logs(from, to) {
    try {
      return await this.rpc.request({
        method: 'eth_getLogs',
        params: [{ address: this.address, topics: [this.topicDeposit], fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16) }],
      });
    } catch (e) {
      if (from >= to) throw e;
      const mid = (from + to) / 2n; // an endpoint that refuses a wide range: split it
      return [...(await this.logs(from, mid)), ...(await this.logs(mid + 1n, to))];
    }
  }

  /**
   * Rebuilds the tree from Deposit events up to one block and checks it against the pool at that block:
   * the count against nextIndex() and the root against currentRoot(). A missing or extra event fails here,
   * before any proof is made.
   */
  async sync({ minBlock } = {}) {
    let head = BigInt(await this.rpc.request({ method: 'eth_blockNumber', params: [] }));
    for (let i = 0; minBlock !== undefined && head < BigInt(minBlock); i++) {
      if (i > 120) throw new Error(`RPC is behind block ${minBlock}`);
      await new Promise((ok) => setTimeout(ok, 500));
      head = BigInt(await this.rpc.request({ method: 'eth_blockNumber', params: [] }));
    }
    const from = this.synced === null ? this.deployBlock : this.synced + 1n;
    const tree = this.tree ?? new Tree(this.prover);
    const found = [];
    if (from <= head) {
      for (const l of await this.logs(from, head)) {
        const d = bytes(l.data);
        found.push({ index: Number(readUint(d, D)), commitment: readDigest(d, 0) });
      }
    }
    found.sort((a, b) => a.index - b.index);
    const fresh = new Tree(this.prover, tree.levels[0]);
    for (const f of found) {
      if (f.index !== fresh.size) throw new Error(`deposit events out of order or missing at leaf ${fresh.size}`);
      fresh.insert(f.commitment);
    }
    const block = '0x' + head.toString(16);
    const count = Number(await this.callUint('nextIndex()', [], { block }));
    if (count !== fresh.size) throw new Error(`read ${fresh.size} deposits, the pool reports ${count}`);
    const root = readDigest(await this.call('currentRoot()', [], { block }), 0);
    if (!sameDigest(root, fresh.root())) throw new Error('the tree rebuilt from events does not match the pool root');
    this.tree = fresh;
    this.synced = head;
    return fresh;
  }

  /** { deposited, leafIndex, spent } for a note, from the pool and its events. */
  async status(note) {
    this.checkNote(note);
    const tree = await this.sync();
    const leafIndex = tree.indexOf(commitmentOf(this.prover, note));
    const spent = !!(await this.callUint('isSpent(uint32[9])', [encodeDigest(nullifierOf(this.prover, note, this.ctx))]));
    return { deposited: leafIndex >= 0, leafIndex: leafIndex >= 0 ? leafIndex : null, spent };
  }

  // -------- withdrawals

  /**
   * Proves a withdrawal of `note` to `ext.recipient`; recipient, relayer, fee, paymentRef and destination chain
   * are bound into the proof, so nobody who carries it (a relayer) can change them.
   * Returns { root, nullifier, ext, proof, ms, calldata }.
   */
  async proveWithdrawal(note, ext, { minBlock } = {}) {
    this.checkNote(note);
    const x = normalizeExt(ext, this.chainId);
    if (x.destChainId !== this.chainId) throw new Error('the pool pays only on its own chain');
    if (x.fee > this.denomination) throw new Error('fee exceeds the denomination');
    const nullifier = nullifierOf(this.prover, note, this.ctx);
    if (await this.callUint('isSpent(uint32[9])', [encodeDigest(nullifier)])) throw new Error('this note was already withdrawn');
    const tree = await this.sync({ minBlock });
    const index = tree.indexOf(commitmentOf(this.prover, note));
    if (index < 0) throw new Error('this note is not in the pool (yet)');
    const ext9 = extDataHashOf(this.prover, x);
    const words = [...note.spend, ...note.view, ...tree.path(index).flat(), index, ...this.ctx, ...ext9];
    const r = this.prover.prove(STATEMENT.WITHDRAW, words);
    const [root, nul, ctx, eh] = r.public;
    if (!sameDigest(root, tree.root()) || !sameDigest(nul, nullifier) || !sameDigest(ctx, this.ctx) || !sameDigest(eh, ext9))
      throw new Error('the prover returned other public values than expected');
    const w = { pool: this.address, root, nullifier, ext: x, proof: r.proof, ms: r.ms };
    w.calldata = this.withdrawCalldata(w);
    return w;
  }

  withdrawCalldata({ root, nullifier, ext, proof }) {
    if (proof.length > MAX_PROOF) throw new Error('proof too large');
    const pad = new Uint8Array((32 - (proof.length % 32)) % 32);
    return this.data(
      'withdraw(uint32[9],uint32[9],(address,address,uint256,bytes32,uint256),bytes)',
      encodeDigest(root), encodeDigest(nullifier), encodeExt(ext), wordUint(32 * 24), wordUint(proof.length), proof, pad,
    );
  }

  /** Sends a proven withdrawal from `signer` (who then pays the gas and appears as the sender). */
  async withdraw(w, signer, { gas } = {}) {
    const calldata = w.calldata ?? this.withdrawCalldata(w);
    await this.simulate(calldata, signer.address);
    const hash = await signer.sendTransaction({ to: this.address, data: calldata, gas });
    const receipt = await waitForReceipt(this.rpc, hash);
    if (receipt.status !== '0x1') throw new Error(`withdrawal failed: ${hash}`);
    return { hash, receipt };
  }

  /** eth_call of a withdrawal: throws with the pool's reason if the chain would refuse it. */
  async simulate(calldata, from) {
    try {
      await this.rpc.request({ method: 'eth_call', params: [{ from, to: this.address, data: calldata }, 'latest'] });
    } catch (e) {
      throw new Error(`the pool would refuse this withdrawal: ${e.reason ?? e.message}`);
    }
  }

  // -------- disclosures (no transaction; checked against the verifier the pool uses)

  /** "This deposit is mine", for the auditor whose code is `nonce` (a digest the auditor chose). */
  proveDisclosure(note, nonce = randomDigest()) {
    this.checkNote(note);
    checkDigest(nonce, 'auditor nonce');
    const r = this.prover.prove(STATEMENT.DISCLOSE, [...note.spend, ...note.view, ...nonce]);
    const [commitment, tag, n] = r.public;
    return { statement: STATEMENT.DISCLOSE, pool: this.address, chainId: this.chainId, commitment, tag, nonce: n, proof: r.proof, ms: r.ms };
  }

  /** "This deposit and this withdrawal (nullifier) are one note in this pool", for one auditor's code. */
  proveReceipt(note, nonce = randomDigest()) {
    this.checkNote(note);
    checkDigest(nonce, 'auditor nonce');
    const r = this.prover.prove(STATEMENT.RECEIPT, [...note.spend, ...note.view, ...this.ctx, ...nonce]);
    const [commitment, nullifier, ctx, n, tag] = r.public;
    return { statement: STATEMENT.RECEIPT, pool: this.address, chainId: this.chainId, commitment, nullifier, ctx, nonce: n, tag, proof: r.proof, ms: r.ms };
  }

  /**
   * What an auditor runs: the proof against the verifier the pool's registry names (eth_call, no gas), the
   * commitment against the pool, and, for a receipt, the nullifier against the pool's spent set and its ctx.
   */
  async checkDisclosure(d, { expectedNonce } = {}) {
    if (d.pool.toLowerCase() !== this.address) throw new Error('disclosure for another pool');
    if (expectedNonce && !sameDigest(expectedNonce, d.nonce)) return { ok: false, why: 'made for another auditor code' };
    const pub =
      d.statement === STATEMENT.DISCLOSE ? [d.commitment, d.tag, d.nonce] :
      d.statement === STATEMENT.RECEIPT ? [d.commitment, d.nullifier, d.ctx, d.nonce, d.tag] : null;
    if (!pub) return { ok: false, why: 'unknown statement' };
    if (d.statement === STATEMENT.RECEIPT && !sameDigest(d.ctx, this.ctx)) return { ok: false, why: 'receipt for another pool' };
    const registry = hex((await this.call('registry()')).slice(12));
    const verifier = hex(bytes(await this.rpc.request({
      method: 'eth_call', params: [{ to: registry, data: hex(selector(this.prover, 'verifier()')) }, 'latest'],
    })).slice(12));
    const flat = pub.flat();
    const proof = bytes(d.proof instanceof Uint8Array ? hex(d.proof) : d.proof);
    const data = hex(concat(
      selector(this.prover, 'verifyProof(uint8,uint32[],bytes)'), wordUint(d.statement), wordUint(0x60),
      wordUint(0x60 + 32 * (1 + flat.length)), wordUint(flat.length), ...flat.map((x) => wordUint(x)),
      wordUint(proof.length), proof, new Uint8Array((32 - (proof.length % 32)) % 32),
    ));
    let valid = false;
    try {
      valid = readUint(bytes(await this.rpc.request({ method: 'eth_call', params: [{ to: verifier, data }, 'latest'] })), 0) === 1n;
    } catch { valid = false; }
    if (!valid) return { ok: false, why: 'the verifier refuses the proof' };
    if (!(await this.callUint('commitmentInPool(uint32[9])', [encodeDigest(d.commitment)]))) return { ok: false, why: 'no such deposit in this pool' };
    const out = { ok: true, verifier };
    if (d.statement === STATEMENT.RECEIPT) out.withdrawn = !!(await this.callUint('isSpent(uint32[9])', [encodeDigest(d.nullifier)]));
    return out;
  }
}

/** Disclosures as JSON (digests as numbers, the proof as hex) and back. */
export const disclosureToJson = (d) => JSON.stringify({ ...d, chainId: String(d.chainId), proof: hex(d.proof), ms: undefined });
export function disclosureFromJson(text) {
  const d = JSON.parse(text);
  for (const k of ['commitment', 'tag', 'nonce', ...(d.statement === STATEMENT.RECEIPT ? ['nullifier', 'ctx'] : [])]) checkDigest(d[k], k);
  return { ...d, chainId: BigInt(d.chainId), proof: bytes(d.proof) };
}

// ---------------------------------------------------------------- the relayer

/**
 * A relayer sends the withdrawal from its own address and pays the gas; the user's wallet does not appear.
 * The relayer and its fee are bound into the proof, so prove with ext.relayer = info().address and a fee of at
 * least info().minFee. It sees the recipient and your IP address.
 */
export class RelayerClient {
  constructor(url, { fetch: f = globalThis.fetch } = {}) {
    this.url = url.replace(/\/$/, '');
    this.fetch = f;
  }
  async info() {
    const r = await this.fetch(`${this.url}/info`);
    if (!r.ok) throw new Error(`relayer: HTTP ${r.status}`);
    const j = await r.json();
    if (!isAddress(j.address)) throw new Error('relayer: bad info');
    return { ...j, chainId: BigInt(j.chainId), pools: j.pools.map((p) => ({ ...p, address: p.address.toLowerCase(), minFee: BigInt(p.minFee) })) };
  }
  /** Hands over a proven withdrawal; resolves to { hash } once the relayer has sent it. */
  async withdraw(w) {
    const body = {
      pool: w.pool,
      root: w.root,
      nullifier: w.nullifier,
      ext: { ...w.ext, fee: String(w.ext.fee), destChainId: String(w.ext.destChainId) },
      proof: hex(w.proof),
    };
    const r = await this.fetch(`${this.url}/withdraw`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`relayer refused: ${j.error ?? 'HTTP ' + r.status}`);
    return j;
  }
}
