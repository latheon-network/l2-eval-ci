// V9 on the test chain as people would use it, with real proofs and the running relayer (RELAY9_URL), paid by the deployer: a deposit, a payment with a
// receipt, a refund, a withdrawal to an empty address, one without the relayer, notes moved from V8.1 and V8,
// and a challenge that the relayer must answer by itself. About 200 LTH; what is left stays under
// keys in STATE_DIR/v9-smoke-*.json, written before any money moves.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { COIN, DEPLOYED, L3_RPC, OLD_DIR, OUT_DIR, STATE_DIR, VENDOR, circuit, deployer, die, env, ethers, hostOf, load, log, lth, prover, provider, reason, require, rpc, save, send, sleep, view, walletStore } from './lib.mjs';
import { HybridPools, HybridWallet, PayRelayer, checkProof, keyToString, newKey, readPaper } from './vendor/pq/sdk/src/wallet.js';
import { OldNotes } from './vendor/pq/sdk/src/move.js';
import { CLAIM_STATE, FastPool, KIND, calldata } from './vendor/pq/sdk/src/fast.js';
import { oldSdk } from './vendor/pq/sdk/src/old.js';
const d = load(DEPLOYED) ?? die('V9 is not installed: ./v9-cmd.sh deploy'), url = env('RELAY9_URL', 'https://explorer.testnet.latheon.xyz/relay9/api'), w = deployer(), host = hostOf(), run = Date.now(), steps = {}; let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? '   ✔' : '   FAIL'} ${name}${detail !== '' ? '   ' + detail : ''}`); steps[name] = !!ok; if (!ok) failed++; }, why = async (p) => { try { await p; return 'accepted'; } catch (e) { return reason(e); } }, balance = (a) => provider.getBalance(a);
const wallet = async (name) => { const key = newKey(); save(path.join(STATE_DIR, `v9-smoke-${run}-${name}.json`), { key: keyToString(prover, BigInt(d.network.chainId), key) }); return new HybridWallet({ pools: await HybridPools.connect({ rpc, prover, host, contract: d.pay, addresses: d.pools.map((p) => p.address), router: d.router, fromBlock: d.deployBlock }), relayer: new PayRelayer(url), key, store: walletStore(path.join(STATE_DIR, `v9-smoke-${run}-${name}-lanes.json`)) }); };
const gas = async (name, hash, ms) => { const r = await provider.send('eth_getTransactionReceipt', [hash]), l1 = Number(r.gasUsedForL1 ?? 0), all = Number(r.gasUsed); steps[name + ' (transaction)'] = { hash, l2: all - l1, l1, feeLTH: lth(BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice)), ...(ms ? { ms } : {}) }; console.log(`     ${hash}  gas ${(all - l1).toLocaleString('en-US')} and ${l1.toLocaleString('en-US')} for data, ${lth(BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice))} LTH${ms ? `, ${ms} ms` : ''}`); return r; };
const plain = ({ to, data, value }) => ({ to, data, value });

async function main() {
  const s = await new PayRelayer(url).status(); if (!s.enabled) die('the relayer is not ready: ./v9-cmd.sh relayer-setup, docker compose restart relayer-v9'); check('the relayer serves these contracts', s.contract === d.pay.toLowerCase() && s.mover === d.mover.toLowerCase() && s.pools.length === d.pools.length, url);
  log('1. A deposit and a payment'); const buyer = await wallet('buyer'), shop = await wallet('shop');
  { const r = await send(w, 'deposit', plain(await buyer.depositTx(161))); await gas('deposit of 161 (4 notes)', r.hash); await buyer.scan({ minBlock: r.blockNumber }); check('161 deposited, found in four notes', buyer.state.balance === 161 && buyer.state.unspent.length === 4); }
  const order = await shop.newOrder(37, { shop: 'Smoke test', items: [['Coffee', 2, 10], ['Cake', 1, 17]] }), t = performance.now(), paid = await buyer.pay({ code: order.code, price: 37 }); await gas('payment of 37', paid.txHash, Math.round(performance.now() - t));
  check('the shop sees 37, the buyer has 124', await shop.isPaid(order) && buyer.state.balance === 124); check('the same order cannot be paid again', /already paid/.test(await why(buyer.pay({ code: order.code, price: 37 }))));
  { const code = 'smoke-' + run, paper = await readPaper(prover, shop.relayer, await buyer.provePaid(paid.reference, code)), x = await checkProof(shop.pools, paper, code); check('the buyer proves the payment to one checker', x.price === 37 && x.txHash === paid.txHash && /another person/.test(await why(checkProof(shop.pools, paper, 'another')))); }
  log('2. A refund'); { await shop.scan(); const q = await shop.readRefund(await buyer.askRefund(paid.reference, 17)), r = await shop.refund(q, order); await gas('refund of 17', r.txHash); await buyer.scan({ minBlock: r.block ?? 0 }); check('17 came back', buyer.state.balance === 141); }
  log('3. Out of the pools'); { const to = ethers.Wallet.createRandom().address, r = await buyer.withdraw(50, to); for (const x of r.sent) await gas(`withdrawal of ${x.coins} through the relayer`, x.txHash); check('50 at an address that never had a coin', (await balance(to)) === 50n * COIN && buyer.state.balance === 91); }
  { const to = ethers.Wallet.createRandom().address, n = buyer.state.unspent.at(-1), r = await send(w, 'withdrawal without the relayer', plain(await buyer.withdrawTx(n, to))); await gas('withdrawal without the relayer', r.hash); await buyer.scan({ minBlock: r.blockNumber }); check(`${n.coins} without any relayer`, (await balance(to)) === BigInt(n.coins) * COIN && buyer.state.balance === 91 - n.coins); }

  if (env('V9_SMOKE_BIG', '')) {
    log('   the largest note, there and back'); const big = await wallet('big'), r = await send(w, 'deposit of 50000', plain(await big.depositTx(50000))); await big.scan({ minBlock: r.blockNumber }); const t = ethers.Wallet.createRandom().connect(provider); save(path.join(STATE_DIR, `v9-smoke-${run}-big-address.json`), { key: t.privateKey });
    const x = await big.withdraw(50000, t.address); await gas('withdrawal of 50000 through the relayer', x.sent[0].txHash); check('50,000 in one note at a new address, to the last unit', x.sent.length === 1 && (await balance(t.address)) === 50000n * COIN);   // not at the deployer: it may earn the chain's fees
    await send(t, 'back to the deployer', { to: w.address, value: 49999n * COIN }); check('and back to the deployer, 1 LTH left for the fee', (await balance(t.address)) < COIN);
  }
  log('4. From V8.1 and V8'); const { loadDeployments, routerById } = require('./vendor/sdk/src/deployments.js'), { depositAny } = require('./vendor/sdk/src/router.js'), before = buyer.state.balance;
  const cfg = JSON.parse(readFileSync(path.join(VENDOR, 'sdk/deployments.json'), 'utf8')), net = 'latheon-testnet', v81 = load(path.join(OLD_DIR, 'latheon-deployments-v81.json')), v8 = load(path.join(OLD_DIR, 'latheon-deployments-v8.json'));
  Object.assign(cfg.networks[net], { chainId: d.network.chainId, rpcUrl: L3_RPC, v81Verifier: v81.verifiers.withdraw, ...(v8.verifiers?.withdraw ? { v8Verifier: v8.verifiers.withdraw } : {}) }); const now = { 'v8.1-native': v81, 'v8-native': v8 };   // the addresses of this chain, which in the rehearsal are not the test chain's
  cfg.routers = cfg.routers.filter((r) => r.network === net && ['v8.1', 'v8'].includes(r.version) && (r.id === `${net}:LTH:v8.1` || r.id === `${net}:LTH:v8`)).map((r) => ({ ...r, address: (r.version === 'v8' ? v8 : v81).routers[0].address, deployBlock: (r.version === 'v8' ? v8 : v81).routers[0].deployBlock }));
  cfg.pools = cfg.pools.filter((p) => p.network === net && now[p.version]).map((p) => { const x = now[p.version].pools.find((y) => y.amount === p.amount); return x && { ...p, address: x.address, deployBlock: x.deployBlock }; }).filter(Boolean);
  const reg = loadDeployments(cfg), routers = ['v8.1', 'v8'].map((v) => routerById(reg, `${net}:LTH:${v}`)), old = await OldNotes.connect({ rpc, prover, old: oldSdk({ provider, circuit }), routers, mover: d.mover }); let sum = 0;
  for (const [r, v, coins] of [[routers[0], 'V8.1', 16], [routers[1], 'V8', 11]]) {
    const k = (await depositAny(w, r, BigInt(coins) * COIN)).masterKey; save(path.join(STATE_DIR, `v9-smoke-${run}-${v}.json`), { key: String(k) }); const f = await old.find(k), m = await buyer.moveIn(old, f.unspent); await gas(`${coins} moved from ${v}`, m.txHashes[0]); sum += coins; check(`${coins} moved from ${v}, the old key is empty`, m.moved === coins && (await old.find(k)).balance === 0 && buyer.state.balance === before + sum);
  }
  log('5. Somebody objects to an honest payment'); {
    const pool = await FastPool.connect({ rpc, prover, address: d.pools.find((p) => p.coins === 50).address }), mine = s.pools.find((p) => p.address === pool.address).relayerIndex, head = await provider.getBlockNumber(), open = []; for (const b of await pool.batches(d.deployBlock, head)) if (b.relayer === mine && (await pool.batch(b.batch)).time + pool.window > Date.now() / 1000 + 600) open.push(b);
    const b = open.at(-1); check('a payment of the relayer that can still be challenged', b); const [C] = await view(d.registry, 'bonds() view returns (uint256,uint256,uint256)'), r = await send(w, 'challenge', { to: pool.address, data: calldata.challenge(prover, b.batch, b.claims, 0, KIND.INVALID), value: C }); await gas('a challenge with a bond of 1 LTH', r.hash); let x; const t0 = Date.now();
    for (let i = 0; i < 60 && (x = await pool.claimState(b.batch, 0)).state === CLAIM_STATE.CHALLENGED; i++) await sleep(5000); check('the relayer defended it by itself with the whole proof', x.state === CLAIM_STATE.DEFENDED, `${Math.round((Date.now() - t0) / 1000)} s`);
    const logs = await provider.getLogs({ address: pool.address, fromBlock: r.blockNumber + 1 }); for (const h of new Set(logs.map((l) => l.transactionHash))) { const tx = await provider.getTransaction(h); if (tx.from.toLowerCase() === s.address && tx.data.length > 60000) await gas('the defence', h); }
  }
  check('no contract keeps a coin', (await Promise.all([d.router, d.pay, d.mover].map(balance))).every((b) => b === 0n));
  save(path.join(OUT_DIR, 'latheon-smoke-v9.json'), { time: new Date().toISOString(), commit: d.commit, chainId: d.network.chainId, relayer: s.address, steps }, 0o644); log(failed ? `${failed} checks FAILED` : 'All checks passed'); process.exit(failed ? 1 : 0);
}
await main().catch((e) => die(reason(e)));
