// Path C of the hybrid pool, off chain: claims, proof files, and a watcher that checks every claim and says which
// to challenge, defend, expire or finalize. Specification: docs/pq-fast-path-spec.md (§2 claims, §6 calls, §8
// publication). No dependencies beyond the prover (for keccak and the STARK ext limbs) and a JSON-RPC provider.
//
// The watcher verifies a claim with eth_call on the registry's current verifiers, with exactly the public values
// the pool's `defend` would use, so a claim it calls valid is one any defender can defend.
//
// Not reviewed, not audited, local dev chain only.
import { bytes, concat, encodeExt, hex, isAddress, readAddress, readDigest, readUint, wordAddress, wordUint } from './abi.js';

export const CLAIM_BYTES = 78;
export const MAX_CLAIMS = 32;
export const FEE_UNITS = 1_000_000n;
export const MODE = { BOTH: 1, PQ: 2, CLASSIC: 3 };
export const KIND = { INVALID: 1, MISSING: 2 };
export const CLAIM_STATE = { OPEN: 0, CHALLENGED: 1, DEFENDED: 2, CANCELLED: 3 };
/** BN254 scalar field: the classic extDataHash is keccak256(ext) mod P_BN254. */
export const P_BN254 = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
export const PROOF_FILE_FORMAT = 'latheon-fast-proofs/1';
const D = 9;

const te = new TextEncoder();
const sel = (prover, s) => prover.keccak(te.encode(s)).slice(0, 4);
const digestBytes = (d) => {
  if (!Array.isArray(d) || d.length !== D) throw new Error('a digest is nine values');
  const out = new Uint8Array(4 * D);
  d.forEach((x, i) => new DataView(out.buffer).setUint32(4 * i, Number(x)));
  return out;
};
const bigFromBytes = (b) => b.reduce((a, x) => (a << 8n) | BigInt(x), 0n);

// ---------------------------------------------------------------- claims (spec §2)

/** First 16 bytes of keccak256(nine big-endian u32): the post-quantum nullifier's key. */
export const pqKey = (prover, nullifier) => prover.keccak(digestBytes(nullifier)).slice(0, 16);
/** First 16 bytes of keccak256(uint256 nullifierHash): the classic nullifier's key. */
export const classicKey = (prover, nullifierHash) => prover.keccak(wordUint(nullifierHash)).slice(0, 16);

/**
 * One 78-byte claim. Keys absent in the mode are zero: pass `pqNullifier: null` in mode CLASSIC and
 * `classicNullifier: null` in mode PQ. `reference` is 16 bytes (hex).
 */
export function encodeClaim(prover, { pqNullifier, classicNullifier, index, recipient, feeUnits = 0, relayerIndex, reference = '0x' + '00'.repeat(16) }) {
  if (!isAddress(recipient) || /^0x0{40}$/i.test(recipient)) throw new Error('recipient must be a non-zero address');
  const fee = BigInt(feeUnits);
  if (fee < 0n || fee > FEE_UNITS) throw new Error('fee is in millionths of the denomination, at most 1,000,000');
  const ref = bytes(reference);
  if (ref.length !== 16) throw new Error('reference is 16 bytes');
  const c = new Uint8Array(CLAIM_BYTES);
  const dv = new DataView(c.buffer);
  if (pqNullifier) c.set(pqKey(prover, pqNullifier), 0);
  if (classicNullifier !== null && classicNullifier !== undefined) c.set(classicKey(prover, classicNullifier), 16);
  dv.setUint32(32, Number(index));
  c.set(bytes(recipient.toLowerCase()), 36);
  dv.setUint32(56, Number(fee));
  dv.setUint16(60, Number(relayerIndex));
  c.set(ref, 62);
  return c;
}

export function decodeClaim(b) {
  if (b.length !== CLAIM_BYTES) throw new Error('a claim is 78 bytes');
  const dv = new DataView(b.buffer, b.byteOffset, b.length);
  return {
    pqKey: b.slice(0, 16),
    classicKey: b.slice(16, 32),
    index: dv.getUint32(32),
    recipient: hex(b.slice(36, 56)),
    feeUnits: dv.getUint32(56),
    relayerIndex: dv.getUint16(60),
    reference: hex(b.slice(62, 78)),
  };
}

export function splitClaims(claims) {
  const b = bytes(claims);
  if (b.length === 0 || b.length % CLAIM_BYTES) throw new Error('claims are a whole number of 78-byte claims');
  const out = [];
  for (let i = 0; i < b.length; i += CLAIM_BYTES) out.push(b.slice(i, i + CLAIM_BYTES));
  return out;
}

/** The ext the claim's proofs must be made for (spec §2): fee in wei from the millionths, reference left-aligned. */
export function claimExt(claim, { relayer, denomination, chainId }) {
  const c = claim instanceof Uint8Array ? decodeClaim(claim) : claim;
  const ref = new Uint8Array(32);
  ref.set(bytes(c.reference), 0);
  return { recipient: c.recipient, relayer, fee: (BigInt(denomination) * BigInt(c.feeUnits)) / FEE_UNITS, paymentRef: hex(ref), destChainId: BigInt(chainId) };
}

/** keccak256 of the five ext words, as the pool's claimExtDataHash(bytes) returns it. */
export const extKeccak = (prover, ext) => prover.keccak(encodeExt(ext));
export const classicExtDataHash = (prover, ext) => bigFromBytes(extKeccak(prover, ext)) % P_BN254;

/** The id a proof file and a mirror use for a claim: keccak256 of its 78 bytes. */
export const claimId = (prover, claim) => hex(prover.keccak(bytes(claim)));

// ---------------------------------------------------------------- proof files (spec §8)

/**
 * One entry of a proof file: everything `defend` needs for one claim. The wallet makes it when it hands its
 * proofs to a relayer, and may publish it to mirrors itself; the relayer publishes one file per batch.
 */
export function proofEntry({ claim, classicRoot, classicNullifier, root, nullifier, classicProof, proof }) {
  const cp = bytes(classicProof ?? '0x' + '00'.repeat(256));
  if (cp.length !== 256) throw new Error('the classic proof is eight words');
  return {
    claim: hex(bytes(claim)),
    classicRoot: String(BigInt(classicRoot)),
    classicNullifier: String(BigInt(classicNullifier ?? 0)),
    root: (root ?? Array(D).fill(0)).map(Number),
    nullifier: (nullifier ?? Array(D).fill(0)).map(Number),
    classicProof: hex(cp),
    proof: hex(bytes(proof ?? '0x')),
  };
}

export function proofFile({ chainId, pool, batch = null, entries }) {
  return { format: PROOF_FILE_FORMAT, chainId: String(chainId), pool: pool.toLowerCase(), batch: batch === null ? null : String(batch), entries };
}

export function parseProofFile(text) {
  const f = typeof text === 'string' ? JSON.parse(text) : text;
  if (f.format !== PROOF_FILE_FORMAT || !Array.isArray(f.entries)) throw new Error('not a fast-path proof file');
  return f;
}

/**
 * Fetches the entry for one claim from mirrors (GET {base}/claims/{claimId}.json, answering an entry or a whole
 * file). Answers that are not an entry for exactly this claim are ignored. null when no mirror has it.
 */
export async function fetchEntry(prover, bases, claim, { fetch: f = globalThis.fetch } = {}) {
  const id = claimId(prover, claim);
  const want = hex(bytes(claim));
  for (const base of bases) {
    try {
      const res = await f(`${base.replace(/\/$/, '')}/claims/${id}.json`);
      if (!res.ok) continue;
      const j = await res.json();
      const list = j && j.format === PROOF_FILE_FORMAT ? j.entries : [j];
      const e = (list || []).find((x) => x && x.claim === want);
      if (e) return e;
    } catch {
      // an unreachable mirror is the same as one without the entry
    }
  }
  return null;
}

/** Publishes an entry to mirrors (POST {base}/claims, body the entry). Returns the bases that accepted it. */
export async function publishEntry(bases, entry, { fetch: f = globalThis.fetch } = {}) {
  const ok = [];
  for (const base of bases) {
    try {
      const res = await f(`${base.replace(/\/$/, '')}/claims`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(entry) });
      if (res.ok) ok.push(base);
    } catch {
      // try the next one
    }
  }
  return ok;
}

// ---------------------------------------------------------------- the pool, read and written through eth_call

/** Calldata for the pool's path-C calls (exact ABI, as the pool decodes it). */
export const calldata = {
  challenge: (prover, batch, claims, k, kind) => {
    const c = bytes(claims);
    return hex(concat(sel(prover, 'challenge(uint256,bytes,uint256,uint8)'), wordUint(batch), wordUint(0x80), wordUint(k), wordUint(kind), abiBytes(c)));
  },
  expire: (prover, batch, claims, k) =>
    hex(concat(sel(prover, 'expire(uint256,bytes,uint256)'), wordUint(batch), wordUint(0x60), wordUint(k), abiBytes(bytes(claims)))),
  /** `mask`: bit k settles claim k; the pool passes over claims that are disputed or settled already. */
  finalize: (prover, batch, claims, mask = 0xffffffff) =>
    hex(concat(sel(prover, 'finalize(uint256,bytes,uint256)'), wordUint(batch), wordUint(0x60), wordUint(mask), abiBytes(bytes(claims)))),
  collect: (prover, who) => hex(concat(sel(prover, 'collect(address)'), wordAddress(who))),
  claimBatch: (prover, claims, fronted) => hex(concat(sel(prover, 'claimBatch(bytes,bool)'), wordUint(0x40), wordUint(fronted ? 1 : 0), abiBytes(bytes(claims)))),
  defend: (prover, batch, k, claims, e) => {
    const c = abiBytes(bytes(claims));
    const head = concat(
      sel(prover, 'defend(uint256,uint256,uint256,uint256,uint32[9],uint32[9],uint256[8],bytes,bytes)'),
      wordUint(batch), wordUint(k), wordUint(BigInt(e.classicRoot)), wordUint(BigInt(e.classicNullifier)),
      ...e.root.map((x) => wordUint(x)), ...e.nullifier.map((x) => wordUint(x)), bytes(e.classicProof),
      wordUint(32 * 32), wordUint(32 * 32 + c.length),
    );
    return hex(concat(head, c, abiBytes(bytes(e.proof))));
  },
};

function abiBytes(b) {
  const pad = (32 - (b.length % 32)) % 32;
  return concat(wordUint(b.length), b, new Uint8Array(pad));
}

/**
 * Reads a hybrid pool's fast-path state and checks claims against its verifiers. Every read is an eth_call or a
 * log query, nothing is sent; the caller sends what `plan` proposes with its own signer.
 */
export class FastPool {
  static async connect({ rpc, prover, address }) {
    if (!isAddress(address)) throw new Error('pool address');
    const p = new FastPool(rpc, prover, address.toLowerCase());
    p.chainId = BigInt(await rpc.request({ method: 'eth_chainId', params: [] }));
    p.denomination = readUint(await p.call('denomination()'), 0);
    p.registry = readAddress(await p.call('registry()'), 0);
    const params = await p.call('fastPathParams()');
    p.window = Number(readUint(params, 0));
    p.defenceWindow = Number(readUint(params, 1));
    if (!p.window) throw new Error('the fast path is off in this pool');
    p.ctx = readDigest(await p.call('ctx()'), 0);
    p.classicCtx = readUint(await p.call('classicCtx()'), 0);
    p.topics = Object.fromEntries(['ClaimBatch(uint256,uint256,bool,bytes)', 'Challenged(uint256,uint256,address,uint8)'].map((s) => [s.split('(')[0], hex(prover.keccak(te.encode(s)))]));
    return p;
  }

  constructor(rpc, prover, address) {
    Object.assign(this, { rpc, prover, address });
  }

  async call(signature, args = [], to = this.address) {
    const data = hex(concat(sel(this.prover, signature), ...args));
    return bytes(await this.rpc.request({ method: 'eth_call', params: [{ to, data }, 'latest'] }));
  }

  async verifiers() {
    const r = await this.call('verifiers()', [], this.registry);
    return { pq: readAddress(r, 0), classic: readAddress(r, 1), mode: Number(readUint(r, 2)) };
  }

  async relayerAddress(index) {
    return readAddress(await this.call('relayer(uint256)', [wordUint(index)]), 0);
  }

  async batch(b) {
    const r = await this.call('batch(uint256)', [wordUint(b)]);
    const n = (i) => Number(readUint(r, i));
    return { hash: hex(r.slice(0, 32)), relayer: n(1), time: n(2), mode: n(3), fronted: n(4) === 1, count: n(5), open: n(6), done: n(7) === 1, settled: n(8) };
  }

  async claimState(b, k) {
    const r = await this.call('claimState(uint256,uint256)', [wordUint(b), wordUint(k)]);
    return { challenger: readAddress(r, 0), time: Number(readUint(r, 1)), state: Number(readUint(r, 2)), kind: Number(readUint(r, 3)) };
  }

  /** ClaimBatch events in [from, to]: { batch, relayer, fronted, claims (hex), block, tx }. */
  async batches(from, to = 'latest') {
    const logs = await this.rpc.request({
      method: 'eth_getLogs',
      params: [{ address: this.address, fromBlock: '0x' + BigInt(from).toString(16), toBlock: to === 'latest' ? to : '0x' + BigInt(to).toString(16), topics: [this.topics.ClaimBatch] }],
    });
    return logs.map((l) => {
      const d = bytes(l.data);
      const len = Number(readUint(d, 2));
      return { batch: Number(BigInt(l.topics[1])), relayer: Number(BigInt(l.topics[2])), fronted: readUint(d, 0) === 1n, claims: hex(d.slice(96, 96 + len)), block: Number(BigInt(l.blockNumber)), tx: l.transactionHash };
    });
  }

  /**
   * Checks a proof entry for one claim exactly as `defend` would, with eth_call on the registry's verifiers:
   * { ok: true } or { ok: false, reason }. `mode` is the batch's mode.
   */
  async checkEntry(claimBytes, entry, mode) {
    const claim = decodeClaim(bytes(claimBytes));
    if (!entry || entry.claim !== hex(bytes(claimBytes))) return { ok: false, reason: 'no entry for this claim' };
    const needC = mode !== MODE.PQ;
    const needPq = mode !== MODE.CLASSIC;
    const rootsHash = hex(await this.call('rootsHash(uint256)', [wordUint(claim.index)]));
    const mine = hex(this.prover.keccak(concat(wordUint(BigInt(entry.classicRoot)), digestBytes(entry.root))));
    if (rootsHash !== mine) return { ok: false, reason: 'roots do not match the deposit' };
    if (needC && hex(classicKey(this.prover, BigInt(entry.classicNullifier))) !== hex(claim.classicKey)) return { ok: false, reason: 'classic nullifier does not match the claim' };
    if (needPq && hex(pqKey(this.prover, entry.nullifier)) !== hex(claim.pqKey)) return { ok: false, reason: 'nullifier does not match the claim' };
    const relayer = await this.relayerAddress(claim.relayerIndex);
    const ext = claimExt(claim, { relayer, denomination: this.denomination, chainId: this.chainId });
    const v = await this.verifiers();
    if (needC) {
      const pub = [BigInt(entry.classicRoot), BigInt(entry.classicNullifier), this.classicCtx, classicExtDataHash(this.prover, ext)];
      const data = concat(sel(this.prover, 'verifyProof(uint256[2],uint256[2][2],uint256[2],uint256[4])'), bytes(entry.classicProof), ...pub.map((x) => wordUint(x)));
      if (!(await this.verifierSays(v.classic, data))) return { ok: false, reason: 'invalid classic proof' };
    }
    if (needPq) {
      const extLimbs = this.prover.keccakLimbs(encodeExt(ext));
      const pub = [...entry.root, ...entry.nullifier, ...this.ctx, ...extLimbs];
      const proof = bytes(entry.proof);
      const data = concat(
        sel(this.prover, 'verifyProof(uint8,uint32[],bytes)'), wordUint(1), wordUint(0x60), wordUint(0x60 + 32 * (1 + pub.length)),
        wordUint(pub.length), ...pub.map((x) => wordUint(x)), abiBytes(proof),
      );
      if (!(await this.verifierSays(v.pq, data))) return { ok: false, reason: 'invalid proof' };
    }
    return { ok: true };
  }

  async verifierSays(to, data) {
    try {
      const r = bytes(await this.rpc.request({ method: 'eth_call', params: [{ to, data: hex(data) }, 'latest'] }));
      return r.length === 32 && readUint(r, 0) === 1n;
    } catch {
      return false;
    }
  }

  /**
   * What to do about one batch, given a way to find proof entries (`findEntry(claimBytes)`, e.g. the relayer's
   * file then mirrors) and the time now (seconds). Proposes, never sends:
   *   challenge (kind 1 if an entry exists and fails, kind 2 if none was found) while the window is open;
   *   defend a challenged claim when a valid entry is at hand; expire a challenge whose defence window is over;
   *   finalize, once the window is over, every claim that is neither disputed nor settled (`mask`), without
   *   waiting for the disputed ones.
   * `graceSeconds`: how long after the claim a missing entry is tolerated before a kind-2 challenge.
   */
  async plan(ev, { findEntry, now, graceSeconds = 600 }) {
    const b = await this.batch(ev.batch);
    const params = await this.call('fastPathParams()');
    const bond = { [KIND.INVALID]: readUint(params, 2), [KIND.MISSING]: readUint(params, 4) };
    if (b.done) return [];
    const claims = splitClaims(ev.claims);
    const actions = [];
    const windowOpen = now < b.time + this.window;
    let mask = 0;
    for (let k = 0; k < claims.length; k++) {
      const st = await this.claimState(ev.batch, k);
      if (!windowOpen && (st.state === CLAIM_STATE.OPEN || st.state === CLAIM_STATE.DEFENDED) && !((b.settled >>> k) & 1)) mask = (mask | (1 << k)) >>> 0;
      if (st.state === CLAIM_STATE.OPEN && windowOpen) {
        const entry = await findEntry(claims[k]);
        if (!entry) {
          if (now >= b.time + graceSeconds && bond[KIND.MISSING] > 0n) actions.push({ action: 'challenge', kind: KIND.MISSING, k, value: bond[KIND.MISSING], data: calldata.challenge(this.prover, ev.batch, ev.claims, k, KIND.MISSING) });
        } else {
          const r = await this.checkEntry(claims[k], entry, b.mode);
          if (!r.ok) actions.push({ action: 'challenge', kind: KIND.INVALID, k, value: bond[KIND.INVALID], reason: r.reason, data: calldata.challenge(this.prover, ev.batch, ev.claims, k, KIND.INVALID) });
        }
      } else if (st.state === CLAIM_STATE.CHALLENGED) {
        if (now >= st.time + this.defenceWindow) {
          actions.push({ action: 'expire', k, data: calldata.expire(this.prover, ev.batch, ev.claims, k) });
        } else {
          const entry = await findEntry(claims[k]);
          if (entry && (await this.checkEntry(claims[k], entry, b.mode)).ok) actions.push({ action: 'defend', k, data: calldata.defend(this.prover, ev.batch, k, ev.claims, entry) });
        }
      }
    }
    if (mask) actions.push({ action: 'finalize', mask, data: calldata.finalize(this.prover, ev.batch, ev.claims, mask) });
    return actions;
  }
}
