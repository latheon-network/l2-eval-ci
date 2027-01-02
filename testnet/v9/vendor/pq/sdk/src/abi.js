// Small ABI helpers for the post-quantum pool's fixed interface (no dependencies).

export const hex = (b) => '0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export function bytes(h) {
  if (h instanceof Uint8Array) return h;
  if (typeof h !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(h)) throw new Error('not a 0x hex string');
  const out = new Uint8Array((h.length - 2) / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 + 2 * i, 4 + 2 * i), 16);
  return out;
}

export function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function isAddress(a) {
  return typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);
}

export function wordUint(v) {
  let x = BigInt(v);
  if (x < 0n || x >= 1n << 256n) throw new Error('uint256 out of range');
  const w = new Uint8Array(32);
  for (let i = 31; i >= 0; i--, x >>= 8n) w[i] = Number(x & 0xffn);
  return w;
}

export function wordAddress(a) {
  if (!isAddress(a)) throw new Error(`not an address: ${a}`);
  const w = new Uint8Array(32);
  w.set(bytes(a.toLowerCase()), 12);
  return w;
}

export function wordBytes32(b) {
  const v = bytes(b);
  if (v.length !== 32) throw new Error('bytes32 must be 32 bytes');
  return v;
}

export const encodeDigest = (d) => concat(...d.map((x) => wordUint(x)));

export function readUint(data, word) {
  let x = 0n;
  for (const b of data.slice(32 * word, 32 * word + 32)) x = (x << 8n) | BigInt(b);
  return x;
}

export function readDigest(data, word) {
  const d = [];
  for (let i = 0; i < 9; i++) d.push(Number(readUint(data, word + i)));
  return d;
}

export const readAddress = (data, word) => hex(data.slice(32 * word + 12, 32 * word + 32));

/** The five static words of ExtData: (recipient, relayer, fee, paymentRef, destChainId). */
export function encodeExt(ext) {
  return concat(
    wordAddress(ext.recipient),
    wordAddress(ext.relayer),
    wordUint(ext.fee),
    wordBytes32(ext.paymentRef),
    wordUint(ext.destChainId),
  );
}

/** Revert reason of an `Error(string)` payload, or null. */
export function revertReason(data) {
  if (typeof data !== 'string' || !data.startsWith('0x08c379a0')) return null;
  const raw = bytes('0x' + data.slice(10));
  const n = Number(readUint(raw, 1));
  return new TextDecoder().decode(raw.slice(64, 64 + n));
}
