// A person without coins after the upgrade: private money leaves the V8.1 pools through the relayer to a new, empty address.
// Env: LATHEON (checkout of latheon-network/Latheon with sdk and test/native-v8 installed), DEPLOYED (folder of latheon-deployments-v81.json), L3_RPC,
// RELAY_URL, DEPLOYER_KEY (deposits 6 LTH). A https://….localhost address is asked at 127.0.0.1 and its self-made certificate is accepted.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import https from 'node:https';
import path from 'node:path';
const { LATHEON, DEPLOYED, L3_RPC, RELAY_URL, DEPLOYER_KEY } = process.env, sdk = createRequire(path.resolve(LATHEON, 'sdk/src/x.js')), { ethers } = createRequire(path.resolve(LATHEON, 'test/native-v8/x.js'))('ethers');
const { loadDeployments, routerById } = sdk('./deployments.js'), { depositAny, withdrawByAmount, findNotes } = sdk('./router.js');
const local = (url, o = {}) => new Promise((ok, no) => { const u = new URL(url), q = https.request({ host: '127.0.0.1', port: 443, servername: u.hostname, path: u.pathname + u.search, method: o.method ?? 'GET', headers: { ...o.headers, host: u.hostname }, rejectUnauthorized: false, timeout: 120_000 }, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => ok({ ok: r.statusCode < 300, status: r.statusCode, json: async () => JSON.parse(b), text: async () => b })); }); q.on('error', no); q.on('timeout', () => q.destroy(new Error('timeout'))); q.end(o.body); });
const ask = new URL(RELAY_URL).hostname.endsWith('.localhost') ? local : fetch;
const d = JSON.parse(readFileSync(path.join(DEPLOYED, 'latheon-deployments-v81.json'), 'utf8')), cfg = JSON.parse(readFileSync(path.join(LATHEON, 'sdk/deployments.json'), 'utf8')), id = 'latheon-testnet', net = cfg.networks[id];
Object.assign(net, { chainId: Number(d.network.chainId), rpcUrl: L3_RPC, relayer: RELAY_URL, v81Verifier: d.verifiers.withdraw });
cfg.routers = cfg.routers.filter((r) => r.id === `${id}:LTH:v8.1`).map((r) => ({ ...r, address: d.routers[0].address, deployBlock: 0 }));
cfg.pools = cfg.pools.filter((p) => p.network === id && p.version === 'v8.1-native').map((p) => ({ ...p, address: d.pools.find((x) => x.amount === p.amount)?.address, deployBlock: 0 })).filter((p) => p.address);
if (cfg.pools.length !== d.pools.length) throw new Error(`the SDK knows ${cfg.pools.length} of ${d.pools.length} pools`);
const provider = new ethers.JsonRpcProvider(L3_RPC, undefined, { cacheTimeout: -1 }), owner = new ethers.Wallet(DEPLOYER_KEY, provider), router = routerById(loadDeployments(cfg), `${id}:LTH:v8.1`), E18 = 10n ** 18n, to = ethers.Wallet.createRandom().address;
const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${n}${x !== '' ? '   [' + x + ']' : ''}`); if (!ok) process.exitCode = 1; };
const key = (await depositAny(owner, router, 6n * E18)).masterKey, r = await withdrawByAmount(provider, router, key, 6, to, { viaRelayer: true, fetch: ask });
check('6 LTH through the relayer to an address that never had a coin', r.relayed && (await provider.getBalance(to)) === 6n * E18, r.txHashes.join());
check('the sender on chain is the relayer, not the owner', (await provider.getTransaction(r.txHashes[0])).from !== owner.address); check('nothing is left under the key', (await findNotes(provider, router, key)).total === 0n); process.exit(process.exitCode ?? 0);
