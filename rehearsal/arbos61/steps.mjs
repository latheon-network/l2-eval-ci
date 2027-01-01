// The steps of the rehearsal that talk to the chain. Usage: node steps.mjs STEP OUT_DIR (run.sh calls it). LATHEON = a checkout of latheon-network/Latheon.
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const L = process.env.LATHEON, [step, out] = process.argv.slice(2), at = (p) => path.join(L, p), load = (p) => import(pathToFileURL(at(p)).href), require = createRequire(at('test/native-v8/x.js')), { ethers } = require('ethers');
const provider = new ethers.JsonRpcProvider('http://127.0.0.1:8547', undefined, { cacheTimeout: -1, staticNetwork: true }), owner = new ethers.Wallet(process.env.KEY, provider), file = (n) => path.join(out, n), E18 = 10n ** 18n;
const check = (name, ok, detail = '') => { appendFileSync(file('checks.jsonl'), JSON.stringify({ phase: process.env.PHASE ?? '', check: name, ok: !!ok, detail: String(detail) }) + '\n'); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== '' ? '   [' + detail + ']' : ''}`); if (!ok) process.exitCode = 1; }, note = (name, detail) => { appendFileSync(file('checks.jsonl'), JSON.stringify({ phase: process.env.PHASE ?? '', note: name, detail: String(detail) }) + '\n'); console.log(`NOTE ${name}   [${detail}]`); };
const why = async (p) => { try { await p; return 'accepted'; } catch (e) { return e.reason ?? e.shortMessage ?? e.message; } }, pre = (a, abi) => new ethers.Contract('0x' + a.padStart(40, '0'), abi, owner);
const arbSys = pre('64', ['function arbOSVersion() view returns (uint256)', 'function arbBlockNumber() view returns (uint256)']), arbOwner = pre('70', ['function scheduleArbOSUpgrade(uint64,uint64)', 'function getAllChainOwners() view returns (address[])', 'function setMinimumL2BaseFee(uint256)', 'function setL1PricePerUnit(uint256)']), arbWasm = pre('71', ['function stylusVersion() view returns (uint16)', 'function activateProgram(address) payable returns (uint16,uint256)', 'function programVersion(address) view returns (uint16)', 'function pageLimit() view returns (uint16)']), version = async () => Number(await arbSys.arbOSVersion()) - 55;
const sdk = () => ({ ...createRequire(at('sdk/src/x.js'))('./router.js'), ...createRequire(at('sdk/src/x.js'))('./deployments.js') });
/** The cheapest Stylus program of V9 (its registry), to see what an upgrade does to a program that is already there. */
async function registry() {
  const br = readFileSync(at('pq/pool/build/hybrid-registry.wasm.br')).toString('hex'), code = 'eff00000' + br, push = (v) => { let h = BigInt(v).toString(16); if (h.length % 2) h = '0' + h; return (0x5f + h.length / 2).toString(16) + h; }, pre0 = [[0, 1], [1, 2], [2, 1], [3, owner.address], [4, 604800]].map(([k, v]) => push(v) + push(k) + '55').join(''), off = pre0.length / 2 + 14;
  const r = await (await owner.sendTransaction({ data: '0x' + pre0 + '62' + (code.length / 2).toString(16).padStart(6, '0') + '80' + '61' + off.toString(16).padStart(4, '0') + '6000396000f3' + code })).wait(); await (await arbWasm.activateProgram(r.contractAddress, { value: E18 })).wait(); return r.contractAddress;
}
const ask = (a) => provider.call({ to: a, data: ethers.id('verifiers()').slice(0, 10) });

const steps = {
  async expect() { const want = Number(process.env.WANT), v = await version(); check(`the chain runs ArbOS ${want}`, v === want, `${await provider.send('web3_clientVersion', [])}, block ${await provider.getBlockNumber()}`); note('Stylus version', await arbWasm.stylusVersion()); if (want === 51) { check('the owner of the chain', (await arbOwner.getAllChainOwners()).includes(owner.address)); await (await arbOwner.setMinimumL2BaseFee(10_000_000n)).wait(); await (await arbOwner.setL1PricePerUnit(0)).wait(); } },   // nobody posts batches here, so the price of data would stay at Ethereum's 50 gwei
  /** Private money that is in the pools before the upgrade. */
  async before() {
    const { startOld } = await load('pq/sdk/test/old-local.mjs'), o = await startOld({ signer: owner, chainId: (await provider.getNetwork()).chainId, router: null }), a = await o.deposit(o.v81, 161), b = await o.deposit(o.v8, 61); writeFileSync(file('before.json'), JSON.stringify({ cfg: o.cfg, v81: a.masterKey, v8: b.masterKey, hash: (await provider.getBlock(1)).hash })); check('161 in V8.1 and 61 in V8, deposited at ArbOS 51', true);
    const p = await registry(); check('a Stylus program works at ArbOS 51', (await ask(p)).length > 2, `program version ${await arbWasm.programVersion(p)}`); writeFileSync(file('program.txt'), p);
  },
  async upgrade() {
    const from = await provider.getBlockNumber(), t = Date.now(), r = await (await arbOwner.scheduleArbOSUpgrade(61, 0)).wait(); await (await owner.sendTransaction({ to: owner.address, value: 0 })).wait(); check('scheduleArbOSUpgrade(61, 0) by the owner', r.status === 1 && await version() === 61, `block ${from} to ${await provider.getBlockNumber()}, ${Date.now() - t} ms`);
  },
  async after() {
    const b = JSON.parse(readFileSync(file('before.json'), 'utf8')), s = sdk(), reg = s.loadDeployments(b.cfg); check('the history is the same chain', (await provider.getBlock(1)).hash === b.hash);
    for (const [v, key, all, part] of [['v8.1', b.v81, 161, 61], ['v8', b.v8, 61, 11]]) { const router = s.routerById(reg, 'latheon-testnet:LTH:' + v), to = ethers.Wallet.createRandom().address, f = await s.findNotes(provider, router, key); check(`${v}: the notes from before the upgrade are found`, f.total === BigInt(all) * E18, ethers.formatEther(f.total)); await s.withdrawByAmount(owner, router, key, part, to); check(`${v}: ${part} of them withdrawn to a new address`, (await provider.getBalance(to)) === BigInt(part) * E18 && (await s.findNotes(provider, router, key)).total === BigInt(all - part) * E18); }
  },
  /** ArbOS 59 raises the Stylus version: a program activated before must be activated again. */
  async program() {
    const p = readFileSync(file('program.txt'), 'utf8'), said = await why(ask(p)); note('a program activated at ArbOS 51, after the upgrade', said === 'accepted' ? 'still answers' : said); if (said !== 'accepted') { note('gas estimate of an activation', await why(arbWasm.activateProgram.estimateGas(p, { value: E18 }))); const r = await (await arbWasm.activateProgram(p, { value: E18, gasLimit: 30_000_000n })).wait(); note('gas of the activation, sent with a fixed limit', r.gasUsed); check('… works again after activateProgram', (await ask(p)).length > 2, `program version ${await arbWasm.programVersion(p)}`); } else check('… works', true);
  },
  async table() {   // gas of every step of today's smoke tests in each phase
    const phases = ['51-old-node', '51-new-node', '61-new-node'], rows = new Map(); for (const p of phases) for (const f of ['v6', 'v7', 'v8', 'v81-pools']) { const n = file(`${p}/latheon-smoke-${f}.json`); if (!existsSync(n)) continue; for (const [k, x] of Object.entries(JSON.parse(readFileSync(n, 'utf8')).steps)) if (x?.gasUsed) { const id = `${f}: ${k}`; rows.set(id, { ...rows.get(id), [p]: Number(x.gasUsedExecution ?? x.gasUsed) }); } }
    const md = ['| Step | ArbOS 51, old node | ArbOS 51, new node | ArbOS 61 | change |', '|---|---|---|---|---|', ...[...rows].map(([k, r]) => `| ${k} | ${phases.map((p) => r[p]?.toLocaleString('en-US') ?? '-').join(' | ')} | ${r[phases[0]] && r[phases[2]] ? ((100 * (r[phases[2]] - r[phases[0]])) / r[phases[0]]).toFixed(2) + ' %' : '-'} |`)].join('\n'); writeFileSync(file('gas.md'), md + '\n'); console.log(md);
  },
};
await steps[step](); process.exit(process.exitCode ?? 0);
