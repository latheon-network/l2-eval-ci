// Shared by deploy.mjs, relayer.mjs and smoke.mjs: the chain, the sources in vendor/, the files. Testnet only.
import { createRequire } from 'node:module';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import * as pq from './vendor/pq/sdk/src/index.js';
import { createHost } from './vendor/pq/sdk/src/host.js';
export const HERE = path.dirname(new URL(import.meta.url).pathname), VENDOR = path.join(HERE, 'vendor'), require = createRequire(import.meta.url);
export const env = (k, d) => process.env[k]?.trim() || d, COIN = 10n ** 18n, lth = (x) => ethers.formatEther(x);
export const L3_RPC = env('L3_RPC', 'http://127.0.0.1:8449'), STATE_DIR = env('STATE_DIR', path.join(HERE, 'secret')), OUT_DIR = env('OUT_DIR', path.join(HERE, 'out')), OLD_DIR = env('OLD_DIR', path.join(HERE, '..', 'latheon', 'out'));
export const SIZES = [50000, 10000, 5000, 1000, 500, 100, 50, 10, 5, 1], DEPLOYED = path.join(OUT_DIR, 'latheon-deployments-v9.json');
export const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a), die = (m) => { console.error('\nERROR: ' + m); process.exit(1); }, sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
export const load = (p, d = null) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : d);
/** Whole or not at all: a file with keys must survive a power cut. */
export function save(p, o, mode = 0o600) { mkdirSync(path.dirname(p), { recursive: true }); const f = openSync(p + '.tmp', 'w', mode); try { writeSync(f, JSON.stringify(o, null, 1) + '\n'); fsyncSync(f); } finally { closeSync(f); } renameSync(p + '.tmp', p); }
export const provider = new ethers.JsonRpcProvider(L3_RPC, undefined, { cacheTimeout: -1, batchMaxCount: 1 }), rpc = pq.httpProvider(L3_RPC);
export const prover = await pq.loadProver(readFileSync(path.join(VENDOR, 'latheon_pq.wasm')));
export const call = (signature, ...args) => { const i = new ethers.Interface(['function ' + signature]); return i.encodeFunctionData(i.fragments[0], args); };
export async function view(to, signature, ...args) { const i = new ethers.Interface(['function ' + signature]), r = i.decodeFunctionResult(i.fragments[0], await provider.call({ to, data: i.encodeFunctionData(i.fragments[0], args) })); return r.length === 1 ? r[0] : r; }

const key = (k) => { k = k.trim(); if (/^[0-9a-fA-F]{64}$/.test(k)) k = '0x' + k; if (!/^0x[0-9a-fA-F]{64}$/.test(k)) die('the key must be 64 hex characters (optionally with 0x)'); return k; };
export const walletOf = (k) => new ethers.Wallet(key(k), provider);
export const deployer = () => walletOf(env('DEPLOYER_KEY', '') || die('DEPLOYER_KEY is empty: use ../v9-cmd.sh, which asks for it'));
/** What the SDK calls a signer. */
export const signerOf = (wallet) => ({ address: wallet.address, sendTransaction: async ({ to, data = '0x', value = 0n, gas }) => (await wallet.sendTransaction({ to, data, value, ...(gas ? { gasLimit: gas } : {}) })).hash });
export async function send(wallet, label, tx) {
  let sent; try { sent = await wallet.sendTransaction(tx); } catch (e) { throw new Error(`${label}: ${reason(e)}`); }
  const r = await sent.wait().catch((e) => e.receipt); if (r?.status !== 1) throw new Error(`${label}: the transaction failed: ${sent.hash}`);
  const raw = await provider.send('eth_getTransactionReceipt', [r.hash]), l1 = BigInt(raw.gasUsedForL1 ?? 0); return Object.assign(r, { l2: Number(r.gasUsed - l1), l1: Number(l1) });
}
export function reason(e) { const d = e?.data ?? e?.info?.error?.data ?? e?.error?.data; if (typeof d === 'string' && d.startsWith('0x08c379a0')) try { return ethers.AbiCoder.defaultAbiCoder().decode(['string'], '0x' + d.slice(10))[0]; } catch { /* below */ } const said = e?.error?.message ?? e?.info?.error?.message; if (said && /coalesce/.test(e?.shortMessage ?? '')) return 'the node says: ' + said;   // ethers hides what it does not know
  return e?.reason || e?.shortMessage || e?.message || String(e); }

/** withdraw_v6 or withdraw_v7: from the cache, else from the pinned commit; the SDK checks the hash of every file either way. */
export async function circuit(name) {
  const { loadCircuit } = require('./vendor/sdk/src/prove.js'), { CIRCUITS } = require('./vendor/sdk/src/constants.js'), dir = path.join(env('CIRCUIT_CACHE', path.join(HERE, '.circuits')), name), s = CIRCUITS[name];
  if (existsSync(path.join(dir, s.zkey))) return loadCircuit(name, { dir });
  log(`downloading ${name}`); const c = await loadCircuit(name, { download: true }); mkdirSync(dir, { recursive: true }); const { writeFileSync } = await import('node:fs'); writeFileSync(path.join(dir, s.wasm), c.wasm); writeFileSync(path.join(dir, s.zkey), c.zkey); return c;
}
export const hostOf = () => createHost({ circuit: () => circuit('withdraw_v7'), ethers });
/** A wallet's memory in a file: the number of a lane must survive a crash. */
export const walletStore = (file) => ({ get: (k, d) => load(file, {})[k] ?? d, set: (k, v) => { save(file, { ...load(file, {}), [k]: v }); return true; } });
export { ethers, pq };
