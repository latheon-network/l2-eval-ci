// Moving notes of today's pools (V8, V8.1) into the V9 pools (docs/pq-release-design.md, §7): the calldata of contracts/LatheonMoveV9.sol, shared
// by wallet and relayer, and OldNotes, which finds the notes of an old key and proves them for a move.
// Not reviewed, not audited, local dev chain only.
import { bytes, concat, encodeDigest, hex, isAddress, readUint, wordUint } from './abi.js';
const te = new TextEncoder(), need = (ok, what) => { if (!ok) throw new Error(what); };
export const MAX_MOVE = 16;
const field = (x) => wordUint(BigInt(x));
/** abi.encode(total, classic[], pq[]) as in instructionsHash; `head` more words stand before these three. */
function orderWords(total, outs) {
  const n = outs.length; return { list: concat(wordUint(n), ...outs.map((o) => field(o.classic))), pq: concat(wordUint(n), ...outs.map((o) => encodeDigest(o.pq))), total: wordUint(total) };
}
/** What every proof of a move names as its payment reference. `outs`: [{ classic, pq }], in the router's order. */
export function moveReference(prover, total, outs) { const w = orderWords(total, outs); return hex(prover.keccak(concat(w.total, wordUint(0x60), wordUint(0x60 + w.list.length), w.list, w.pq))); }
/** `notes`: [{ pool, proof: 8 words, root, nullifierHash }]; all numbers may be decimal or hex text. */
export function moveCalldata(prover, { notes, total, outs }) {
  const w = orderWords(total, outs), list = concat(wordUint(notes.length), ...notes.flatMap((n) => { need(Array.isArray(n.proof) && n.proof.length === 8, 'not a move'); return [n.pool, ...n.proof, n.root, n.nullifierHash].map(field); }));
  return hex(concat(prover.keccak(te.encode('move((uint256,(uint256[2],uint256[2][2],uint256[2]),uint256,uint256)[],uint256,uint256[],uint32[9][])')).slice(0, 4), wordUint(0x80), w.total, wordUint(0x80 + list.length), wordUint(0x80 + list.length + w.list.length), list, w.list, w.pq));
}

/**
 * The notes of an old key. `old`: what today's SDK (sdk/src) gives for it, see old.js. `routers`: entries of deployments.json.
 * `mover`: the contract; its pools are read from it, so a note of a pool it does not serve is counted, not moved.
 */
export class OldNotes {
  static async connect({ rpc, prover, old, routers, mover }) {
    need(isAddress(mover), 'the contract that moves notes'); const o = Object.assign(new OldNotes(), { rpc, prover, old, routers, mover: mover.toLowerCase(), index: new Map() });
    const view = async (signature, ...args) => readUint(bytes(await rpc.request({ method: 'eth_call', params: [{ to: o.mover, data: hex(concat(prover.keccak(te.encode(signature)).slice(0, 4), ...args)) }, 'latest'] })), 0);
    o.router = '0x' + (await view('router()')).toString(16).padStart(40, '0'); const n = Number(await view('poolCount()'));
    (await Promise.all(Array.from({ length: n }, (_, i) => view('pools(uint256)', wordUint(i))))).forEach((a, i) => o.index.set('0x' + a.toString(16).padStart(40, '0'), i)); return o;
  }
  /** { unspent, balance, other }: notes that can move; `other` counts coins of this key in pools the contract does not serve. */
  async find(text) {
    const all = await this.old.find(this.routers, text), coins = (l) => l.reduce((s, n) => s + n.pool.amount, 0), has = (n) => this.index.has(n.pool.address.toLowerCase()), unspent = all.filter((n) => !n.spent && has(n)).sort((a, b) => b.pool.amount - a.pool.amount);
    return { unspent, balance: coins(unspent), other: coins(all.filter((n) => !n.spent && !has(n))), spent: all.filter((n) => n.spent).length };
  }
  /** Notes in, notes out: all proofs of one move, at most 16 notes. Nothing is sent. `outs`: [{ classic, pq }] worth the same. */
  async prove(notes, outs, onProof) {
    need(notes.length >= 1 && notes.length <= MAX_MOVE, 'At most 16 notes in one move'); const total = notes.reduce((s, n) => s + n.pool.denomination, 0n), paymentRef = moveReference(this.prover, total, outs), made = [];
    for (const n of notes) { made.push({ pool: this.index.get(n.pool.address.toLowerCase()), ...await this.old.prove(n, { recipient: this.mover, paymentRef }) }); onProof?.(made.length, notes.length); }
    return { notes: made, total: String(total), outs: outs.map((o) => ({ classic: String(o.classic), pq: o.pq })) };
  }
}
