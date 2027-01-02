// Today's SDK (sdk/src) as move.js needs it. In a file of its own: it brings the whole of ethers into a page.
// Not reviewed, not audited, local dev chain only.
import hashes from '../../../sdk/src/poseidon.js';
import notes from '../../../sdk/src/notes.js';
import proving from '../../../sdk/src/prove.js';
import tree from '../../../sdk/src/merkleTree.js';
import router from '../../../sdk/src/router.js';

/** The notes of a master key or of one note, and their proofs. `circuit(name)` gives withdraw_v6 or withdraw_v7. */
export function oldSdk({ provider, circuit }) {
  const files = new Map(), filesOf = (name) => { if (!files.has(name)) files.set(name, Promise.resolve(circuit(name))); return files.get(name); }, zeros = hashes.computeZeroCascade(20), trees = new Map();
  return {
    async find(list, text) {
      text = String(text).trim();
      if (notes.isNote(text)) {
        const k = notes.decodeNote(text), r = list.find((x) => x.net.chainId === k.chainId && x.pools.some((p) => p.address === k.address)); if (!r) throw new Error('This note is not of the pools before');
        const pool = r.pools.find((p) => p.address === k.address), commitment = hashes.commitmentFor(pool.version, k.spendKey, k.viewKey), nullifierHash = hashes.nullifierFor(pool, k.spendKey, k.viewKey), [d, s] = await Promise.all([tree.fetchDeposits(provider, pool), tree.fetchSpent(provider, pool)]), i = d.findIndex((x) => x.commitment === commitment);
        trees.set(pool.address, d); return i < 0 ? [] : [{ ...k, pool, commitment, nullifierHash, leafIndex: i, spent: s.has(nullifierHash) }];
      }
      if (!notes.isMasterKey(text)) throw new Error('This is not a key of the pools before');
      const key = notes.parseMasterKey(text), out = [];
      for (const r of list.filter((x) => x.net.chainId === key.chainId)) { const f = await router.findNotes(provider, r, key, { anyRouter: true }); r.pools.forEach((p, i) => trees.set(p.address, f.deposits[i])); out.push(...f.notes); }
      return out;
    },
    /** { proof: 8 words, root, nullifierHash }, as decimal text. */
    async prove(n, { recipient, paymentRef }) {
      let t = trees.get(n.pool.address); if (Array.isArray(t)) { const levels = tree.buildTreeLevels(t.map((d) => d.commitment), zeros); t = { path: (i) => tree.getMerklePath(levels, i, zeros) }; trees.set(n.pool.address, t); }
      const { pathElements, pathIndices, root } = t.path(n.leafIndex), input = proving.buildWithdrawInput({ version: n.pool.version, spendKey: n.spendKey, viewKey: n.viewKey, pathElements, pathIndices, root, nullifierHash: n.nullifierHash, recipient, relayer: '0x' + '00'.repeat(20), fee: 0n, ctx: hashes.contextOf(n.pool), nullifierV81: !!n.pool.nullifierV81, destChainId: n.pool.net.chainId, paymentRef });
      const g = await proving.proveWithdraw(input, await filesOf(n.pool.circuit)); return { proof: [...g.pA, ...g.pB[0], ...g.pB[1], ...g.pC].map(String), root: String(g.pubSignals[0]), nullifierHash: String(g.pubSignals[1]) };
    },
  };
}
