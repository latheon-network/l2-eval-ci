'use strict';
/*
 * Adds denominations to the V8.1 generation (after deploy-v81): new LatheonShieldedPoolV81Native pools next to the ones
 * already deployed, one LatheonDistributionPoolV81Native router over all of them, and LatheonPayRouterV3 (QR payments)
 * over that router. Nothing deployed before is changed: the existing pools keep their notes and stay in use.
 *   Default set: 10000 5000 1000 500 100 50 10 5 1 LTH (V81_DENOMS="..." for another one; it must contain every
 *   denomination already deployed, each must divide the one before, and there can be at most 16).
 * Verifiers, guardian and PoseidonT3 are those of OUT_DIR/latheon-deployments-v81.json, which is then rewritten: all pools,
 * the new router (the router it replaces moves to previousRouters) and payRouters. The relayer and the quests service
 * read that file when they start.
 *
 *   L3_RPC=http://127.0.0.1:8449 node deploy-v81-pools.js      (asks for the deployer key without echo, or DEPLOYER_KEY)
 * Re-runnable: finished deployments are kept in STATE_DIR/latheon-deploy-v81-pools.json and reused.
 */
const path = require('path');
const { ethers, ART, E18, STATE_DIR, OUT_DIR, env, log, die, retry, connect, loadJson, saveJson } = require('./lib');
const P = 21888242871839275222246405745257275088548364400416034343698204186575808495617n, LEVELS8 = 20;
const WANT = env('V81_DENOMS', '10000 5000 1000 500 100 50 10 5 1').split(/[\s,]+/).map(Number);

async function main() {
  if (!WANT.length || WANT.length > 16 || WANT.some((d, i) => !Number.isInteger(d) || d < 1 || (i > 0 && (WANT[i - 1] <= d || WANT[i - 1] % d)))) die('V81_DENOMS: at most 16 whole numbers, largest first, each dividing the one before');
  const file = path.join(OUT_DIR, 'latheon-deployments-v81.json'), v81 = loadJson(file, null);
  if (!v81) die('run deploy-v81 first');
  const C = ART.contracts;
  if (!C.RouterV81Native || !C.PayRouterV3) die('these artifacts have no RouterV81Native and PayRouterV3: rebuild with build.js');
  const have = new Map(v81.pools.map((p) => [p.amount, p]));
  for (const a of have.keys()) if (!WANT.includes(a)) die(`V81_DENOMS leaves out the deployed ${a} LTH pool`);
  const { provider, wallet, me, chainId } = await connect();
  if (chainId !== v81.network.chainId) die(`RPC chain ${chainId} is not the deployed chain ${v81.network.chainId}`);
  log(`Chain ${chainId}, deployer ${me}, balance ${ethers.formatEther(await retry(() => provider.getBalance(me), 'balance'))} LTH`);
  const verifier = v81.verifiers.withdraw, guardian = v81.guardian ? v81.guardian.address : ethers.ZeroAddress, poseidon = v81.network.poseidon;
  for (const [n, a] of [['verifier', verifier], ['PoseidonT3', poseidon], ...v81.pools.map((p) => ['pool ' + p.amount, p.address])]) if ((await retry(() => provider.getCode(a), 'code')) === '0x') die(`${n} ${a} has no code on this chain`);

  const statePath = path.join(STATE_DIR, 'latheon-deploy-v81-pools.json');
  let st = loadJson(statePath, null);
  if (st && (st.chainId !== chainId || st.deployer !== me || st.verifier !== verifier || st.set !== WANT.join())) die(statePath + ' belongs to another chain, deployer, verifier or set of denominations; move it away to start over');
  if (!st) st = { chainId, deployer: me, verifier, set: WANT.join(), addr: {}, tx: {} };
  const save = () => saveJson(statePath, st); save();
  async function deploy(name, c, args, code) {
    if (st.addr[name] && (await retry(() => provider.getCode(st.addr[name]), 'code')) !== '0x') { log(`   ${name}: ${st.addr[name]} (already deployed)`); return st.addr[name]; }
    const x = await retry(() => new ethers.ContractFactory(c.abi, code || c.bytecode, wallet).deploy(...args), 'deploy ' + name);
    const rc = await retry(() => x.deploymentTransaction().wait(), 'receipt ' + name);
    if (rc.status !== 1) die(name + ': deployment reverted');
    st.addr[name] = rc.contractAddress; st.tx[name] = { hash: rc.hash, block: rc.blockNumber, gasUsed: rc.gasUsed.toString(), latheonCommit: ART.source.commit }; save();
    log(`   ${name}: ${rc.contractAddress}  (block ${rc.blockNumber}, gas ${rc.gasUsed})`);
    return rc.contractAddress;
  }

  log(`1. Deploy: ${WANT.filter((a) => !have.has(a)).length} new pools, the router over ${WANT.length} pools, the pay router`);
  let code = C.PoolV81Native.bytecode; const refs = C.PoolV81Native.linkReferences;
  for (const f in refs) for (const l in refs[f]) for (const { start, length } of refs[f][l]) code = code.slice(0, 2 + start * 2) + poseidon.slice(2).toLowerCase() + code.slice(2 + start * 2 + length * 2);
  if (/__\$/.test(code)) die('pool bytecode still has an unlinked library placeholder');
  const id = v81.network.id, pools = [];
  for (const a of WANT) {
    if (have.has(a) && !st.addr['PoolV81_' + a]) { pools.push(have.get(a)); continue; }
    const address = await deploy('PoolV81_' + a, C.PoolV81Native, [verifier, BigInt(a) * E18, guardian], code);
    pools.push({ id: `${id}:LTH-${a}:v8.1`, network: id, version: 'v8.1-native', token: 'LTH', amount: a, address, deployBlock: st.tx['PoolV81_' + a].block });
  }
  const router = await deploy('RouterV81x' + WANT.length, C.RouterV81Native, [pools.map((p) => p.address)]);
  const pay = await deploy('PayRouterV3', C.PayRouterV3, [router]);

  log('2. Checks');
  const ok = (cond, what) => { if (!cond) die('check failed: ' + what); log('   ✔ ' + what); };
  const { poseidon2 } = require('poseidon-lite');
  let zc = 0n; for (let i = 0; i < LEVELS8; i++) zc = poseidon2([zc, zc]);
  const abi = ethers.AbiCoder.defaultAbiCoder();
  for (const p of pools) {
    const c = new ethers.Contract(p.address, C.PoolV81Native.abi, provider);
    const [ver, den, lv, z20, g, pg, ctx, paused] = await Promise.all([c.verifier(), c.DENOMINATION(), c.LEVELS(), c.zeros(LEVELS8), c.guardian(), c.payoutGas(), c.ctx(), c.depositsPaused()]);
    const want = BigInt(ethers.keccak256(abi.encode(['string', 'uint256', 'address'], ['latheon.v8.ctx', chainId, p.address]))) % P;
    ok(ver === verifier && den === BigInt(p.amount) * E18 && lv === 20n && z20 === zc && g === guardian && pg >= 100000n && ctx === want && paused === false, `pool ${p.amount}: verifier, denomination, 20 levels, Poseidon, guardian, ctx, deposits open${have.has(p.amount) && !st.addr['PoolV81_' + p.amount] ? ' (deployed before)' : ''}`);
  }
  const R = new ethers.Contract(router, C.RouterV81Native.abi, provider), Y = new ethers.Contract(pay, C.PayRouterV3.abi, provider);
  ok((await R.poolCount()) === BigInt(pools.length) && (await R.MAX_NOTES()) === 32n && (await R.MAX_WITHDRAWALS()) === 16n, `router: ${pools.length} pools, 32 notes per deposit, 16 per withdrawMany`);
  for (let i = 0; i < pools.length; i++) ok((await R.pools(i)) === pools[i].address && (await R.denominations(i)) === BigInt(pools[i].amount) * E18 && (await Y.pools(i)) === pools[i].address, `router and pay router: pool ${i} is ${pools[i].amount} LTH`);
  const sum = pools.reduce((s, p) => s + BigInt(p.amount), 0n), [counts, total] = await R.split(sum * E18);
  ok(total === BigInt(pools.length) && counts.every((x) => x === 1n), `router: ${sum} LTH splits into one note of each pool`);
  ok((await Y.distribution()) === router, 'pay router: works over the new router');

  log('3. Public V8.1 entry');
  const old = v81.routers.filter((r) => r.address !== router);
  const next = { ...v81, pools, routers: [{ id: `${id}:LTH:v8.1`, network: id, token: 'LTH', native: true, version: 'v8.1', address: router, deployBlock: st.tx['RouterV81x' + WANT.length].block }],
    previousRouters: [...(v81.previousRouters || []), ...old], payRouters: [{ network: id, version: 'v3', address: pay, router, deployBlock: st.tx.PayRouterV3.block }, ...(v81.payRouters || []).filter((x) => x.address !== pay)],
    deployTx: { ...v81.deployTx, ...st.tx } };
  saveJson(file, next);
  log('Written ' + file);
}
main().then(() => process.exit(0)).catch((e) => die((e && (e.shortMessage || e.message)) || String(e)));
