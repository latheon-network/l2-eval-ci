'use strict';
/*
 * Smoke test of the larger V8.1 set (deploy-v81-pools) with real proofs:
 *   1. a router deposit of 6 LTH = one note of 5 and one of 1
 *   2. a QR payment through LatheonPayRouterV3: price 2 LTH from the 5 note; the shop (a new, empty address) gets exactly
 *      2 LTH and the change of 3 LTH goes back into the pools; then one change note is withdrawn, so the change is real
 *   3. a router deposit of one note in EVERY pool and withdrawMany of all of them back to the deployer: the money
 *      returns, only gas is spent. It needs that sum for a minute (16,666 LTH for the default set); SMOKE_BIG=no skips it.
 *   L3_RPC=http://127.0.0.1:8449 node smoke-v81-pools.js
 * Every note's keys are saved in STATE_DIR before its deposit is sent, so nothing is lost if the script stops.
 */
const path = require('path');
const crypto = require('crypto');
const { ethers, ART, E18, STATE_DIR, OUT_DIR, env, rnd, log, die, retry, connect, loadJson, saveJson } = require('./lib');
const { commitmentV8, extTupleV8, withdrawProofV81 } = require('./zk');
const Z = ethers.ZeroAddress, abi = ethers.AbiCoder.defaultAbiCoder();

async function main() {
  const v81 = loadJson(path.join(OUT_DIR, 'latheon-deployments-v81.json'), null);
  if (!v81 || !v81.payRouters) die('run deploy-v81-pools first');
  const { provider, wallet, me, chainId } = await connect();
  if (chainId !== v81.network.chainId) die(`RPC chain ${chainId} is not the deployed chain ${v81.network.chainId}`);
  const C = ART.contracts, dp = v81.pools, at = (a) => dp.findIndex((p) => p.amount === a);
  const R = new ethers.Contract(v81.routers[0].address, C.RouterV81Native.abi, wallet), Y = new ethers.Contract(v81.payRouters[0].address, C.PayRouterV3.abi, wallet);
  const P = dp.map((p) => new ethers.Contract(p.address, C.PoolV81Native.abi, wallet));
  const sum = dp.reduce((s, p) => s + BigInt(p.amount), 0n), big = env('SMOKE_BIG', 'yes') !== 'no';
  const have = await retry(() => provider.getBalance(me), 'balance');
  log(`Deployer ${me}, balance ${ethers.formatEther(have)} LTH`);
  if (big && have < (sum + 50n) * E18) die(`step 3 needs ${sum + 50n} LTH for a minute (they come back); run with SMOKE_BIG=no to skip it`);
  const result = { chainId, started: new Date().toISOString(), steps: {} };
  const step = async (name, send) => {
    const rc = await retry(async () => (await send()).wait(), name); if (rc.status !== 1) die(name + ': reverted');
    const raw = await retry(() => provider.send('eth_getTransactionReceipt', [rc.hash]), 'raw receipt').catch(() => null);
    const l1 = raw && raw.gasUsedForL1 !== undefined ? BigInt(raw.gasUsedForL1) : null;
    result.steps[name] = { tx: rc.hash, block: rc.blockNumber, gasUsed: rc.gasUsed.toString(), ...(l1 !== null && { gasUsedExecution: (rc.gasUsed - l1).toString() }) };
    log(`   ✔ ${name}: gas ${rc.gasUsed}${l1 !== null ? ` (execution ${rc.gasUsed - l1})` : ''}  ${v81.network.explorerUrl}/tx/${rc.hash}`);
    return rc;
  };
  const ok = (cond, what) => { if (!cond) die('check failed: ' + what); log('   ✔ ' + what); result.steps[what] = true; };
  const ref = () => ethers.hexlify(crypto.randomBytes(32));
  const notesFor = (amounts) => amounts.map((a) => ({ pool: at(a), amount: a, sk: rnd(), vk: rnd() }));
  const keep = (name, notes) => saveJson(path.join(STATE_DIR, `latheon-smoke-v81-pools-${name}-${Date.now()}.json`), notes.map((n) => ({ amount: n.amount, sk: n.sk.toString(), vk: n.vk.toString() })));
  const place = (rc, notes) => { for (const lg of rc.logs) { const i = dp.findIndex((p) => p.address.toLowerCase() === lg.address.toLowerCase()); if (i < 0) continue; const ev = P[i].interface.parseLog(lg); if (!ev || ev.name !== 'Deposit') continue; const n = notes.find((x) => x.pool === i && commitmentV8(x.sk, x.vk) === ev.args.commitment); if (n) n.leaf = Number(ev.args.leafIndex); } if (notes.some((n) => n.leaf === undefined)) die('a deposited note was not found in its pool'); };
  const cm = (notes) => notes.map((n) => commitmentV8(n.sk, n.vk));
  const proofFor = async (n, ext) => {
    const pool = P[n.pool], next = Number(await pool.nextIndex()), leaves = new Array(next).fill(null);
    for (const l of await retry(() => pool.queryFilter(pool.filters.Deposit(), dp[n.pool].deployBlock), 'logs')) leaves[Number(l.args.leafIndex)] = l.args.commitment;
    if (leaves.some((x) => x === null)) die('could not rebuild the tree of the ' + n.amount + ' pool');
    const zeros = []; for (let l = 0; l < 20; l++) zeros.push(await pool.zeros(l));
    return withdrawProofV81({ sk: n.sk, vk: n.vk, leaf: n.leaf, leaves, zeros, ctx: await pool.ctx(), ext });
  };

  log('1. Router deposit of 6 LTH');
  const two = notesFor([5, 1]); keep('6', two);
  place(await step('router deposit 6 LTH (2 notes)', () => R.deposit(6n * E18, cm(two), { value: 6n * E18 })), two);

  log('2. A QR payment: price 2 LTH from the 5 note, change 3 LTH');
  const shop = ethers.Wallet.createRandom().address, payer = ethers.Wallet.createRandom().address, order = [shop, 2n * E18, ref()];
  const change = notesFor([1, 1, 1]); keep('change', change);
  const orderRef = await Y.orderRefOf(order), instr = await Y.instructionsHash(order, 5n * E18, cm(change), payer);
  ok(orderRef === ethers.keccak256(abi.encode(['address', 'uint256', 'bytes32'], order)), 'pay router: orderRefOf() equals the reference formula');
  const p5 = await proofFor(two[0], { recipient: Y.target, relayer: Z, fee: 0n, paymentRef: instr, destChainId: BigInt(chainId) });
  const args = [[[two[0].pool, p5.proof, p5.root, p5.nullifierHash]], order, 5n * E18, cm(change), payer];
  let refused = false; try { await Y.pay.staticCall(args[0], [shop, E18, order[2]], args[2], args[3], payer); } catch (e) { refused = true; }
  ok(refused, 'the same payment with a lower price is refused');
  place(await step('QR payment 2 LTH from a 5 note', () => Y.pay(...args)), change);
  ok((await provider.getBalance(shop)) === 2n * E18 && (await provider.getBalance(Y.target)) === 0n, 'the shop received exactly 2 LTH; the pay router holds nothing');
  const to = ethers.Wallet.createRandom().address, e1 = { recipient: to, relayer: Z, fee: 0n, paymentRef: ref(), destChainId: BigInt(chainId) }, p1 = await proofFor(change[0], e1);
  await step('withdraw one change note', () => P[change[0].pool].withdraw(p1.proof, p1.root, p1.nullifierHash, extTupleV8(e1)));
  ok((await provider.getBalance(to)) === E18, 'the change is real money: 1 LTH withdrawn to an empty address');

  if (big) {
    log(`3. One note in every pool (${sum} LTH) and back`);
    const all = notesFor(dp.map((p) => p.amount)); keep('all', all);
    place(await step(`router deposit ${sum} LTH (${all.length} notes)`, () => R.deposit(sum * E18, cm(all), { value: sum * E18 })), all);
    const items = []; for (const n of all) { const e = { recipient: me, relayer: Z, fee: 0n, paymentRef: ref(), destChainId: BigInt(chainId) }, p = await proofFor(n, e); items.push([n.pool, p.proof, p.root, p.nullifierHash, 0n, e.paymentRef]); }
    ok((await R.withdrawMany.staticCall(items, me, Z)) === BigInt(all.length), `withdrawMany would pay all ${all.length} notes`);
    const rc = await step(`withdrawMany ${all.length} notes`, () => R.withdrawMany(items, me, Z));
    const ev = rc.logs.filter((l) => l.address.toLowerCase() === R.target.toLowerCase()).map((l) => R.interface.parseLog(l)).find((e) => e.name === 'WithdrawnMany');
    ok(ev && ev.args.paid === BigInt(all.length) && ev.args.skipped === 0n && have - (await provider.getBalance(me)) < 50n * E18, `all ${sum} LTH came back to the deployer`);
  } else log('3. Skipped (SMOKE_BIG=no): the larger pools were NOT tested with real money');
  ok((await provider.getBalance(R.target)) === 0n, 'the router holds nothing');
  result.big = big; result.finished = new Date().toISOString();
  saveJson(path.join(OUT_DIR, 'latheon-smoke-v81-pools.json'), result);
  log('All checks passed. Written ' + path.join(OUT_DIR, 'latheon-smoke-v81-pools.json'));
}
main().then(() => process.exit(0)).catch((e) => die((e && (e.shortMessage || e.message)) || String(e)));
