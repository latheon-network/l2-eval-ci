// The prover and hash module (pq/latheon-pq built for wasm32). Everything the SDK hashes or proves goes
// through it, so the browser and Node compute exactly what the circuits and the pool compute.
// Not reviewed, not audited, not for real funds.

export const P = 2130706433; // KoalaBear: 2^31 - 2^24 + 1
export const D = 9; // field elements per digest
export const DEPTH = 20;
// KEY (6) is wallet side only: notes from a master key (pq/latheon-pq/src/keys.rs), never inside a statement.
export const TAG = { NK: 1, NULL: 2, COMMIT: 3, NODE: 4, DISC: 5, KEY: 6 };
export const STATEMENT = { WITHDRAW: 1, DISCLOSE: 2, RECEIPT: 3 };
const PUBLIC_DIGESTS = { 1: 4, 2: 3, 3: 5 };

/** Loads the module from bytes (Node) or a URL / Response (browser). */
export async function loadProver(source) {
  let instance;
  if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
    ({ instance } = await WebAssembly.instantiate(source, {}));
  } else {
    const res = typeof source === 'string' || source instanceof URL ? await fetch(source) : source;
    if (!res.ok) throw new Error(`prover module: HTTP ${res.status}`);
    ({ instance } = await WebAssembly.instantiate(await res.arrayBuffer(), {}));
  }
  return new Prover(instance.exports);
}

function checkDigest(d, what = 'digest') {
  if (!Array.isArray(d) && !(d instanceof Uint32Array)) throw new Error(`${what}: not an array`);
  if (d.length !== D) throw new Error(`${what}: ${d.length} values, expected ${D}`);
  for (const x of d) if (!Number.isInteger(x) || x < 0 || x >= P) throw new Error(`${what}: value not below p`);
}

export class Prover {
  constructor(x) {
    this.x = x;
    for (const f of ['buffer', 'buffer_len', 'prove_lpq1', 'hash_digests', 'keccak', 'keccak_limbs'])
      if (typeof x[f] !== 'function') throw new Error(`prover module lacks ${f}(): rebuild pq/latheon-pq`);
    this.size = x.buffer_len();
  }
  mem() {
    return new Uint8Array(this.x.memory.buffer);
  }
  write(bytes) {
    if (bytes.length > this.size) throw new Error('input larger than the module buffer');
    const at = this.x.buffer();
    this.mem().set(bytes, at);
    return at;
  }
  words(at, n) {
    return Array.from(new Uint32Array(this.mem().slice(at, at + 4 * n).buffer));
  }

  /** H(tag, a, b): the statements' Poseidon2 hash. */
  hash(tag, a, b) {
    checkDigest(a, 'a');
    checkDigest(b, 'b');
    const at = this.write(new Uint8Array(Uint32Array.from([...a, ...b]).buffer));
    if (this.x.hash_digests(tag) !== 1) throw new Error('hash refused its input');
    return this.words(at, D);
  }

  keccak(bytes) {
    const at = this.write(bytes);
    if (this.x.keccak(bytes.length) !== 1) throw new Error('keccak input too large');
    return this.mem().slice(at, at + 32);
  }

  /** limbs(keccak256(bytes)): how the pool turns abi.encode(...) into a digest. */
  keccakLimbs(bytes) {
    const at = this.write(bytes);
    if (this.x.keccak_limbs(bytes.length) !== 1) throw new Error('keccak input too large');
    return this.words(at, D);
  }

  /**
   * Proves one statement. `words` is the witness as u32 values (see pq/latheon-pq `Witness::to_u32s`).
   * The mask seed comes from crypto.getRandomValues: whoever knows it can strip the masks from the proof.
   * Returns { public: digests[], proof: Uint8Array (LPQ1), ms }.
   */
  prove(statement, words) {
    const n = PUBLIC_DIGESTS[statement];
    if (!n) throw new Error('unknown statement');
    for (const x of words) if (!Number.isInteger(x) || x < 0 || x >= P) throw new Error('witness value not below p');
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const input = new Uint8Array(32 + 4 * words.length);
    input.set(seed);
    input.set(new Uint8Array(Uint32Array.from(words).buffer), 32);
    const at = this.write(input);
    seed.fill(0);
    const t = performance.now();
    const len = this.x.prove_lpq1(statement, words.length);
    const ms = performance.now() - t;
    if (!len) throw new Error('the prover refused the witness');
    const flat = this.words(at, n * D);
    const pub = [];
    for (let i = 0; i < n; i++) pub.push(flat.slice(i * D, (i + 1) * D));
    const proof = this.mem().slice(at + 4 * n * D, at + 4 * n * D + len);
    // The module keeps its buffer between calls: wipe the witness and the proof from it.
    this.mem().fill(0, at, at + Math.max(input.length, 4 * n * D + len));
    return { public: pub, proof, ms };
  }
}

export { checkDigest };
