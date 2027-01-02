// What the hybrid wallet needs besides the post-quantum module: the classic half of a note (V8.1's hashes and circuit, taken
// unchanged from sdk/) and ECDSA. Kept out of index.js, which has no dependencies.
// Not reviewed, not audited, local dev chain only.
import hashes from '../../../sdk/src/poseidon.js';
import notes from '../../../sdk/src/notes.js';
import proving from '../../../sdk/src/prove.js';

/** `ethers`: { SigningKey, computeAddress, recoverAddress, hexlify, getAddress }, version 6. `circuit`: what sdk/src/prove.js loadCircuit('withdraw_v7') returns, or { wasm, zkey } bytes of it, or a function that gives either. */
export function createHost({ circuit, ethers: { SigningKey, computeAddress, recoverAddress, hexlify, getAddress } }) {
  let loaded; const files = () => (loaded ??= Promise.resolve(typeof circuit === 'function' ? circuit() : circuit));
  return {
    zeros: hashes.computeZeroCascade(20),
    hash2: hashes.hash2,
    noteKeys: (master, chainId, i) => notes.deriveNoteKeys(master, Number(chainId), i),
    commitment: hashes.computeCommitmentV8,
    nullifier: hashes.computeNullifierHashV81,
    /** The classic proof of one note: { root, nullifier, proof: 256 bytes as hex }. */
    async prove({ sk, vk, path, index, root, ctx, ext }) {
      const input = proving.buildWithdrawInputV8({ spendKey: sk, viewKey: vk, pathElements: path, pathIndices: path.map((_, l) => (index >> l) & 1), root, ctx, nullifierV81: true, ...ext });
      const g = await proving.proveWithdraw(input, await files());
      return { root: BigInt(g.pubSignals[0]), nullifier: BigInt(g.pubSignals[1]), proof: '0x' + [...g.pA, ...g.pB[0], ...g.pB[1], ...g.pC].map((x) => BigInt(x).toString(16).padStart(64, '0')).join('') };
    },
    ecdsa: (secret) => { const k = new SigningKey(hexlify(secret)); return { address: computeAddress(k.publicKey).toLowerCase(), sign: async (d) => k.sign(d).serialized }; },
    checksum: (a) => getAddress(a.toLowerCase()),
    recover: (digest, sig) => recoverAddress(digest, hexlify(sig)).toLowerCase(),
  };
}
