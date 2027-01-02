// Signers. In a browser use `walletSigner(window.ethereum)`: the wallet signs and nobody else sees the key.
// `devKeySigner` signs with a private key held in this process. It is for local dev chains and tests only:
// plain BigInt arithmetic, not constant time, not reviewed. Never give it a key that holds real funds.
import { bytes, concat, hex, isAddress } from './abi.js';

const Pf = 2n ** 256n - 2n ** 32n - 977n;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = [
  0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
];
const mod = (a, m) => ((a % m) + m) % m;
function inv(a, m) {
  let [r0, r1, s0, s1] = [mod(a, m), m, 1n, 0n];
  while (r1) {
    const q = r0 / r1;
    [r0, r1, s0, s1] = [r1, r0 - q * r1, s1, s0 - q * s1];
  }
  return mod(s0, m);
}
function add(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a[0] === b[0] && mod(a[1] + b[1], Pf) === 0n) return null;
  const l = a[0] === b[0] ? (3n * a[0] * a[0] * inv(2n * a[1], Pf)) % Pf : mod((b[1] - a[1]) * inv(b[0] - a[0], Pf), Pf);
  const x = mod(l * l - a[0] - b[0], Pf);
  return [x, mod(l * (a[0] - x) - a[1], Pf)];
}
function mul(k, pt = G) {
  let r = null;
  for (; k > 0n; k >>= 1n, pt = add(pt, pt)) if (k & 1n) r = add(r, pt);
  return r;
}
const big = (b) => b.reduce((x, y) => (x << 8n) | BigInt(y), 0n);
function be(x) {
  if (x === 0n) return new Uint8Array();
  const out = [];
  for (; x > 0n; x >>= 8n) out.unshift(Number(x & 0xffn));
  return Uint8Array.from(out);
}
function rlp(x) {
  if (Array.isArray(x)) {
    const body = concat(...x.map(rlp));
    return concat(len(body.length, 0xc0), body);
  }
  const b = typeof x === 'bigint' || typeof x === 'number' ? be(BigInt(x)) : x;
  if (b.length === 1 && b[0] < 0x80) return b;
  return concat(len(b.length, 0x80), b);
}
function len(n, off) {
  if (n < 56) return Uint8Array.of(off + n);
  const l = be(BigInt(n));
  return concat(Uint8Array.of(off + 55 + l.length), l);
}

/** keccak: (Uint8Array) => Uint8Array(32), e.g. `prover.keccak.bind(prover)`. */
export function devKeySigner(privateKeyHex, rpc, keccak) {
  const key = big(bytes(privateKeyHex));
  if (key <= 0n || key >= N) throw new Error('bad private key');
  const pub = mul(key);
  const address = hex(keccak(concat(be32(pub[0]), be32(pub[1]))).slice(12));
  return {
    address,
    async sendTransaction({ to, data = '0x', value = 0n, gas }) {
      if (to && !isAddress(to)) throw new Error('bad address');
      const chainId = BigInt(await rpc.request({ method: 'eth_chainId', params: [] }));
      const nonce = BigInt(await rpc.request({ method: 'eth_getTransactionCount', params: [address, 'pending'] }));
      const price = BigInt(await rpc.request({ method: 'eth_gasPrice', params: [] })) * 2n;
      const q = { from: address, data, value: '0x' + BigInt(value).toString(16) };
      if (to) q.to = to;
      const g = gas ? BigInt(gas) : (BigInt(await rpc.request({ method: 'eth_estimateGas', params: [q] })) * 13n) / 10n;
      const fields = [nonce, price, g, to ? bytes(to) : new Uint8Array(), BigInt(value), bytes(data)];
      const h = big(keccak(rlp([...fields, chainId, 0n, 0n])));
      let r, s, v;
      for (;;) {
        const k = big(crypto.getRandomValues(new Uint8Array(32)));
        if (k <= 0n || k >= N) continue;
        const R = mul(k);
        r = R[0] % N;
        s = (inv(k, N) * (h + r * key)) % N;
        v = R[1] & 1n;
        if (r && s) break;
      }
      if (s > N / 2n) [s, v] = [N - s, v ^ 1n];
      const raw = rlp([...fields, chainId * 2n + 35n + v, r, s]);
      return rpc.request({ method: 'eth_sendRawTransaction', params: [hex(raw)] });
    },
  };
}
const be32 = (x) => {
  const b = be(x);
  const out = new Uint8Array(32);
  out.set(b, 32 - b.length);
  return out;
};

/** A browser wallet (EIP-1193). The wallet shows and signs every transaction. */
export async function walletSigner(provider) {
  const [address] = await provider.request({ method: 'eth_requestAccounts', params: [] });
  return {
    address,
    async sendTransaction({ to, data = '0x', value = 0n, gas }) {
      const tx = { from: address, to, data, value: '0x' + BigInt(value).toString(16) };
      if (gas) tx.gas = '0x' + BigInt(gas).toString(16);
      return provider.request({ method: 'eth_sendTransaction', params: [tx] });
    },
  };
}
