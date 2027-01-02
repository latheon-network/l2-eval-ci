// Installs V9 (docs/pq-release-design.md in latheon-network/Latheon) on the Latheon test chain, next to everything that is there. Nothing deployed
// before is changed: V8 and V8.1 stay in use, their deposits stay open.
//   the STARK verifier, the registry (mode BOTH, 7-day timelock), nine hybrid pools, the deposit router, the payment contract (Stylus programs),
//   and LatheonMoveV9, which moves notes of the V8 and V8.1 pools.
// Taken from the chain as it is: PoseidonT3, the classic verifier of V8.1 (withdraw_v7), the V8 timelock as guardian (it can pause deposits, never withdrawals).
// Then every value is read back and one note is put into every pool: the first deposit of a pool costs more, and without them a large first deposit
// would not fit one transaction. These 16,666 LTH stay in the pools; their key is in STATE_DIR/v9-first-notes.json.
//
//   node deploy.mjs plan      reads only: what is missing and whether the money suffices
//   node deploy.mjs           DEPLOYER_KEY; can be stopped and run again: what is done is kept in STATE_DIR/v9-deploy.json
// Result: OUT_DIR/latheon-deployments-v9.json. Nothing tells users about V9 until the pages and the demo name it.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { COIN, DEPLOYED, OLD_DIR, SIZES, STATE_DIR, VENDOR, call, deployer, die, env, ethers, hostOf, load, log, lth, pq, prover, provider, reason, rpc, save, send, view, walletStore } from './lib.mjs';
import { HybridPools, HybridWallet, PayRelayer, keyToString, newKey } from './vendor/pq/sdk/src/wallet.js';
const PLAN = process.argv[2] === 'plan', WINDOW = 18 * 3600, DELAY = 7 * 24 * 3600, MODE_BOTH = pq.fast.MODE.BOTH, BONDS = { C: COIN, B: 2n * COIN, M: (8n * COIN) / 10n }, SUM = SIZES.reduce((a, b) => a + b, 0);
const ARBWASM = '0x0000000000000000000000000000000000000071', ARBSYS = '0x0000000000000000000000000000000000000064', manifest = load(path.join(VENDOR, 'manifest.json'));

async function main() {
  const v8 = load(path.join(OLD_DIR, 'latheon-deployments-v8.json')), v81 = load(path.join(OLD_DIR, 'latheon-deployments-v81.json')); if (!v8 || !v81) die('the deployments of V8 and V8.1 are not in ' + OLD_DIR);
  const chainId = (await provider.getNetwork()).chainId; if (Number(chainId) !== v81.network.chainId) die(`this is chain ${chainId}, not the test chain ${v81.network.chainId}`);
  const arbos = Number(await view(ARBSYS, 'arbOSVersion() view returns (uint256)')) - 55; if (arbos < 61) die(`the chain runs ArbOS ${arbos}; V9 is installed after the upgrade to 61, otherwise its programs stop answering at the upgrade`);
  const poseidon = v81.network.poseidon, groth = v81.verifiers.withdraw, guardian = v81.guardian?.address ?? die('V8.1 has no guardian'), old = [...v8.pools, ...v81.pools].map((p) => p.address);
  for (const [n, a] of [['PoseidonT3', poseidon], ['the verifier of withdraw_v7', groth], ['the guardian', guardian], ...old.map((a) => ['an old pool', a])]) if ((await provider.getCode(a)) === '0x') die(`${n} ${a} has no code`);
  const file = path.join(STATE_DIR, 'v9-deploy.json'), st = load(file, { chainId: Number(chainId), commit: manifest.commit, addr: {}, tx: {} });
  if (st.chainId !== Number(chainId)) die(file + ' belongs to another chain'); if (Object.keys(st.addr).length && st.commit !== manifest.commit) die(`${file} was begun with V9 of commit ${st.commit}, vendor/ has ${manifest.commit}: move the file away to start over, or go back to that commit`);
  const names = ['verifier', 'registry', ...SIZES.map((s) => 'pool-' + s), 'router', 'pay', 'mover'], missing = names.filter((n) => !st.addr[n]);
  log(`chain ${chainId}, ArbOS ${arbos}, V9 of Latheon ${manifest.commit.slice(0, 7)}; ${missing.length} of ${names.length} contracts to install${st.first ? '' : `, then a first note into every pool (${SUM} LTH, which stay in the pools)`}`);
  if (PLAN) { const who = env('DEPLOYER_ADDRESS', ''); if (who) { const b = await provider.getBalance(who), need = BigInt((st.first ? 0 : SUM) + 50) * COIN; log(`${who} has ${lth(b)} LTH, needs about ${lth(need)}${b < need ? ': NOT ENOUGH' : ': enough'}`); } return; }
  const w = deployer(), balance = await provider.getBalance(w.address); log(`deployer ${w.address}, ${lth(balance)} LTH`); if (balance < BigInt((st.first ? 0 : SUM) + 50) * COIN) die(`needs ${SUM + 50} LTH`);
  if (st.deployer && st.deployer !== w.address) die(`${file} was begun by ${st.deployer}`); st.deployer = w.address; save(file, st);

  // ---------------------------------------------------------------- contracts
  const keep = (name, r) => { st.addr[name] = r.contractAddress; st.tx[name] = { hash: r.hash, block: r.blockNumber, gas: String(r.gasUsed), l2: r.l2 }; save(file, st); log(`   ${name}: ${r.contractAddress}  (gas ${r.l2.toLocaleString('en-US')} and ${r.l1.toLocaleString('en-US')} for data)`); };
  const there = async (name) => st.addr[name] && (await provider.getCode(st.addr[name])) !== '0x' && (log(`   ${name}: ${st.addr[name]}, already there`), true);
  const push = (v) => { let h = BigInt(v).toString(16); if (h.length % 2) h = '0' + h; return (0x5f + h.length / 2).toString(16) + h; };
  /** A Stylus program. Its settings are written by the deployment itself, so nobody can set them first and no function writes them again. */
  async function program(name, wasm, slots) {
    if (!(await there(name))) { const code = 'eff00000' + readFileSync(path.join(VENDOR, 'programs', wasm + '.wasm.br')).toString('hex'), pre = Object.entries(slots).map(([k, v]) => push(v) + push(k) + '55').join(''), off = pre.length / 2 + 14; keep(name, await send(w, name, { data: '0x' + pre + '62' + (code.length / 2).toString(16).padStart(6, '0') + '80' + '61' + off.toString(16).padStart(4, '0') + '6000396000f3' + code })); }
    const at = st.addr[name], active = () => view(ARBWASM, 'programVersion(address) view returns (uint16)', at).then((v) => Number(v), () => 0), version = Number(await view(ARBWASM, 'stylusVersion() view returns (uint16)'));
    if ((await active()) !== version) {   // once for every code; the node refuses to estimate an activation, so the limit is fixed: about 5 M for the work, and the price of the data
      const data = call('activateProgram(address) payable', at), base = await provider.estimateGas({ from: w.address, to: w.address, data }), r = await send(w, 'activation of ' + name, { to: ARBWASM, data, value: COIN, gasLimit: base * 2n + 12_000_000n }); log(`   ${name}: activated (gas ${r.l2.toLocaleString('en-US')})`);
      if ((await active()) !== version) die(name + ' is not active');
    }
    return at;
  }
  log('1. Contracts');
  const verifier = await program('verifier', 'verifier', {}), registry = await program('registry', 'hybrid-registry', { 0: verifier, 1: groth, 2: MODE_BOTH, 3: w.address, 4: DELAY, 36: BONDS.C, 37: BONDS.B, 38: BONDS.M }), pools = [];
  for (const s of SIZES) pools.push(await program('pool-' + s, 'hybrid', { 0: BigInt(s) * COIN, 1: registry, 2: guardian, 3: chainId, 10: poseidon, 96: WINDOW, 97: WINDOW }));
  const over = { 0: pools.length, ...Object.fromEntries(pools.map((p, i) => [i + 1, p])) }, router = await program('router', 'hybrid-router', over), pay = await program('pay', 'hybrid-pay', over), M = load(path.join(VENDOR, 'LatheonMoveV9.json'));
  if (!(await there('mover'))) keep('mover', await send(w, 'mover', await new ethers.ContractFactory(M.abi, M.bytecode).getDeployTransaction(router, old)));
  const mover = st.addr.mover;

  // ---------------------------------------------------------------- everything read back
  log('2. Checks'); const ok = (c, what) => { if (!c) die('check failed: ' + what); log('   ✔ ' + what); }, same = (a, b) => BigInt(a) === BigInt(b), refused = async (to, data, from, value = 0n) => { try { await provider.call({ to, data, from, value }); return 'accepted'; } catch (e) { return reason(e); } };
  const [va, vc, mode] = await view(registry, 'verifiers() view returns (address,address,uint8)'), [bc, bb, bm] = await view(registry, 'bonds() view returns (uint256,uint256,uint256)');
  ok(same(va, verifier) && same(vc, groth) && Number(mode) === MODE_BOTH, 'registry: both verifiers, both proofs needed'); ok(same(await view(registry, 'admin() view returns (address)'), w.address) && Number(await view(registry, 'delay() view returns (uint256)')) === DELAY, 'registry: changes only by the deployer and only after 7 days');
  ok(bc === BONDS.C && bb === BONDS.B && bm === BONDS.M && Number(await view(registry, 'singleModesUsed() view returns (uint8)')) === 0, 'registry: bonds 1, 2 and 0.8 LTH; never in a single mode');
  const host = hostOf(), abi = ethers.AbiCoder.defaultAbiCoder(), P = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
  for (const [i, p] of pools.entries()) {
    const [d, reg, g, id, hasher, cctx, paused, fast] = await Promise.all([view(p, 'denomination() view returns (uint256)'), view(p, 'registry() view returns (address)'), view(p, 'guardian() view returns (address)'), view(p, 'deployChainId() view returns (uint256)'), view(p, 'classicHasher() view returns (address)'), view(p, 'classicCtx() view returns (uint256)'), view(p, 'depositsPaused() view returns (bool)'), view(p, 'fastPathParams() view returns (uint256,uint256)')]);
    ok(d === BigInt(SIZES[i]) * COIN && same(reg, registry) && same(g, guardian) && id === chainId && same(hasher, poseidon) && !paused && Number(fast[0]) === WINDOW && Number(fast[1]) === WINDOW && cctx === BigInt(ethers.keccak256(abi.encode(['string', 'uint256', 'address'], ['latheon.v8.ctx', chainId, p]))) % P, `pool ${SIZES[i]}: size, registry, guardian, chain, hash, 18-hour windows, deposits open`);
  }
  const hp = await HybridPools.connect({ rpc, prover, host, contract: pay, addresses: pools, router, fromBlock: Math.min(...Object.values(st.tx).map((t) => t.block)) }); ok(hp.coins.join() === SIZES.join(), 'router and payment contract: the same nine pools in the same order');
  ok(same(await view(mover, 'router() view returns (address)'), router) && Number(await view(mover, 'poolCount() view returns (uint256)')) === old.length && (await Promise.all(old.map((a, i) => view(mover, 'pools(uint256) view returns (address)', i)))).every((a, i) => same(a, old[i])), `mover: ${old.length} old pools, this router`);
  ok(/Not the guardian/.test(await refused(pools[0], call('setDepositsPaused(bool)', true), w.address)), 'the deployer cannot pause a pool past the timelock');
  const nobody = ethers.Wallet.createRandom().address; ok((await refused(registry, call('propose(uint8,uint256)', 3, 3), nobody)) !== 'accepted', 'a stranger cannot propose a change');

  // ---------------------------------------------------------------- the first note of every pool
  log('3. A first note in every pool'); const keyFile = path.join(STATE_DIR, 'v9-first-notes.json'); let k = load(keyFile);
  if (!k) { k = { text: keyToString(prover, chainId, newKey()), what: 'the key of the first note of every V9 pool', lanes: {} }; save(keyFile, k); }
  const { keyFromString } = await import('./vendor/pq/sdk/src/wallet.js'), wallet = new HybridWallet({ pools: hp, relayer: new PayRelayer('http://127.0.0.1:1'), key: keyFromString(prover, k.text).key, store: walletStore(path.join(STATE_DIR, 'v9-first-notes-lanes.json')) });
  await wallet.scan(); const empty = hp.list.filter((p) => !p.deposits.length).map((p) => p.coins);
  if (empty.length === SIZES.length) { const r = await send(w, 'the first deposit', await wallet.depositTx(SUM).then(({ to, data, value }) => ({ to, data, value }))); log(`   ${SUM} LTH in nine notes, ${r.hash} (gas ${r.l2.toLocaleString('en-US')})`); await wallet.scan({ minBlock: r.blockNumber }); st.tx.first = { hash: r.hash, block: r.blockNumber, l2: r.l2 }; }
  else for (const c of empty) { const r = await send(w, 'first note of ' + c, await wallet.noteTx(SIZES.indexOf(c)).then(({ to, data, value }) => ({ to, data, value }))); log(`   ${c} LTH, ${r.hash}`); await wallet.scan({ minBlock: r.blockNumber }); }
  ok(hp.list.every((p) => p.deposits.length > 0), 'no pool is empty'); await Promise.all(hp.list.map((p) => hp.trees(p))); ok(true, 'both trees of every pool are what this computer computes'); st.first = true; save(file, st);

  const net = v81.network, block = Math.min(...Object.values(st.tx).map((t) => t.block));
  save(DEPLOYED, { note: 'Latheon V9 on the test chain. Testnet only, not reviewed, not audited, development keys.', network: { id: net.id, chainId: Number(chainId), rpcUrl: net.rpcUrl, explorerUrl: net.explorerUrl }, commit: manifest.commit, pay, router, mover, registry, verifiers: { stark: verifier, classic: groth }, guardian, admin: w.address, poseidon,
    windows: { challenge: WINDOW, defence: WINDOW }, pools: pools.map((address, i) => ({ coins: SIZES[i], address })), deployBlock: block, programs: Object.fromEntries(Object.entries(manifest.files).filter(([p]) => p.startsWith('programs/')).map(([p, h]) => [path.basename(p, '.wasm.br'), h])), deployTx: st.tx }, 0o644);
  log('Written ' + DEPLOYED); log('V9 is installed. Next: the relayer (v9-cmd.sh relayer-init, relayer-fund, relayer-setup).');
}
await main().then(() => process.exit(0)).catch((e) => die(reason(e)));
