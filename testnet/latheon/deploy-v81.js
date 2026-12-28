'use strict';
/*
 * Deploys V8.1 (latheon-network/Latheon docs/dev-ceremony-v81.md, review of 20 December 2026) on the Latheon test chain
 * next to V8, checks every link with read-only calls and real proofs, and writes OUT_DIR/latheon-deployments-v81.json.
 *   WithdrawVerifierV7 (withdraw_v7: the nullifier also depends on viewKey), DiscloseLinkVerifierV2 (disclose_link_v2),
 *   four LatheonShieldedPoolV81Native pools (100 / 50 / 10 / 1 LTH; refuse a commitment they already hold, ctx fixed
 *   at deployment), and a LatheonDistributionPoolV8Native router over them (unchanged contract).
 *   Reused, unchanged: the PoseidonT3 library of the V5 deployment and DiscloseVerifierV2 of V8 (disclose_v2 has no
 *   nullifier).
 *
 * Guardian (pauses deposits, never withdrawals; raises the payout gas limit, never lowers it):
 *   V81_GUARDIAN=v8 (default)       the V8 TimelockController from OUT_DIR/latheon-deployments-v8.json (24-hour delay,
 *                                   proposer and executor the deployer); one key plus a delay, not yet a multisig.
 *   V81_GUARDIAN=none               guardian = address(0).
 *
 * The V8.1 set is not added to latheon-deployments.json (the demo's) by this script; the public entry is
 * OUT_DIR/latheon-deployments-v81.json, read by the relayer (LATHEON_JSON_V81).
 *
 *   L3_RPC=http://127.0.0.1:8449 node deploy-v81.js      (asks for the deployer key without echo, or DEPLOYER_KEY)
 * Re-runnable: finished deployments are kept in STATE_DIR/latheon-deploy-v81.json and reused; option --fresh.
 */
const path = require('path');
const { ethers, ART, E18, DENOMS, STATE_DIR, OUT_DIR, env, rnd, log, die, retry, connect, loadJson, saveJson } = require('./lib');
const { commitmentV8, extDataHashV8, extTupleV8, nullifierV8, withdrawProofV81, discloseLinkProofV81 } = require('./zk');

const FRESH = process.argv.includes('--fresh');
const LEVELS8 = 20;
const P = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const GUARDIAN_MODE = env('V81_GUARDIAN', 'v8');

function linkV81(poseidon) {
  const c = ART.contracts.PoolV81Native;
  let code = c.bytecode;
  for (const f in c.linkReferences) for (const l in c.linkReferences[f]) for (const { start, length } of c.linkReferences[f][l])
    code = code.slice(0, 2 + start * 2) + poseidon.slice(2).toLowerCase() + code.slice(2 + start * 2 + length * 2);
  if (/__\$/.test(code)) die('pool bytecode still has an unlinked library placeholder');
  return code;
}

async function main() {
  if (!['v8', 'none'].includes(GUARDIAN_MODE)) die('V81_GUARDIAN must be v8 or none');
  const dep = loadJson(path.join(OUT_DIR, 'latheon-deployments.json'), null);
  if (!dep) die('run deploy.js first (the network entry and the PoseidonT3 library are needed)');
  const v8 = loadJson(path.join(OUT_DIR, 'latheon-deployments-v8.json'), null);
  if (!v8) die('run deploy-v8 first (its disclose_v2 verifier and guardian are reused)');
  const C = ART.contracts;
  if (!C.PoolV81Native || !C.WithdrawVerifierV7 || !C.DiscloseLinkVerifierV2 || !C.RouterV8Native)
    die('these artifacts have no V8.1 contracts: rebuild with build.js from a Latheon commit that has them');
  const { provider, wallet, me, chainId } = await connect();
  if (chainId !== dep.network.chainId || chainId !== v8.network.chainId) die(`RPC chain ${chainId} is not the deployed chain`);
  log(`Chain ${chainId}, deployer ${me}, balance ${ethers.formatEther(await retry(() => provider.getBalance(me), 'balance'))} LTH`);
  const guardian = GUARDIAN_MODE === 'none' ? ethers.ZeroAddress : (v8.guardian && v8.guardian.address);
  if (!guardian) die('the V8 entry has no guardian; use V81_GUARDIAN=none or deploy a timelock first');
  log(`Guardian: ${GUARDIAN_MODE === 'none' ? 'none (address 0)' : `the V8 TimelockController ${guardian}`}`);
  const poseidon = (dep.network.poseidonDeployedThisRelease || [])[0];
  if (!poseidon || (await provider.getCode(poseidon)) === '0x') die('PoseidonT3 of the V5 deployment not found');
  const discloseV2 = v8.verifiers.disclose;
  if ((await provider.getCode(discloseV2)) === '0x') die('DiscloseVerifierV2 of V8 not found');

  const statePath = path.join(STATE_DIR, 'latheon-deploy-v81.json');
  let st = FRESH ? null : loadJson(statePath, null);
  if (st && (st.chainId !== chainId || st.deployer !== me || st.commit !== ART.source.commit || st.guardian !== guardian))
    die(statePath + ' belongs to another chain, deployer, build or guardian; run with --fresh');
  if (!st) st = { chainId, deployer: me, commit: ART.source.commit, guardian, addr: {}, tx: {} };
  const save = () => saveJson(statePath, st);
  save();

  async function deploy(name, c, args, code) {
    if (st.addr[name] && (await retry(() => provider.getCode(st.addr[name]), 'code')) !== '0x') { log(`   ${name}: ${st.addr[name]} (already deployed)`); return st.addr[name]; }
    const f = new ethers.ContractFactory(c.abi, code || c.bytecode, wallet);
    const x = await retry(() => f.deploy(...args), 'deploy ' + name);
    const rc = await retry(() => x.deploymentTransaction().wait(), 'receipt ' + name);
    if (rc.status !== 1) die(name + ': deployment reverted');
    st.addr[name] = rc.contractAddress; st.tx[name] = { hash: rc.hash, block: rc.blockNumber, gasUsed: rc.gasUsed.toString() }; save();
    log(`   ${name}: ${rc.contractAddress}  (block ${rc.blockNumber}, gas ${rc.gasUsed})`);
    return rc.contractAddress;
  }

  log('1. Deploy V8.1');
  const verifier = await deploy('WithdrawVerifierV7', C.WithdrawVerifierV7, []);
  const discloseLink = await deploy('DiscloseLinkVerifierV2', C.DiscloseLinkVerifierV2, []);
  const code = linkV81(poseidon);
  const pools = [];
  for (const d of DENOMS) pools.push(await deploy('PoolV81_' + d / E18, C.PoolV81Native, [verifier, d, guardian], code));
  const router = await deploy('RouterV81', C.RouterV8Native, [pools]);

  log('2. Checks');
  const ok = (cond, what) => { if (!cond) die('check failed: ' + what); log('   ✔ ' + what); };
  const { poseidon2 } = require('poseidon-lite');
  let zc = 0n; for (let i = 0; i < LEVELS8; i++) zc = poseidon2([zc, zc]);
  const abi = ethers.AbiCoder.defaultAbiCoder();
  for (let i = 0; i < 4; i++) {
    const Pl = new ethers.Contract(pools[i], C.PoolV81Native.abi, provider);
    const [tok, ver, den, lv, z20, g, pg, ctx, paused] = await Promise.all([Pl.token(), Pl.verifier(), Pl.DENOMINATION(), Pl.LEVELS(), Pl.zeros(LEVELS8), Pl.guardian(), Pl.payoutGas(), Pl.ctx(), Pl.depositsPaused()]);
    const wantCtx = BigInt(ethers.keccak256(abi.encode(['string', 'uint256', 'address'], ['latheon.v8.ctx', chainId, pools[i]]))) % P;
    ok(tok === ethers.ZeroAddress && ver === verifier && den === DENOMS[i] && lv === 20n && z20 === zc && g === guardian && pg === 100000n && ctx === wantCtx && paused === false,
      `pool ${DENOMS[i] / E18}: native coin, verifier, denomination, 20 levels, zeros(20) (Poseidon linked), guardian, payout gas 100,000, ctx, deposits open`);
    ok(await Pl.isKnownRoot(zc), `pool ${DENOMS[i] / E18}: the empty tree's root is known`);
  }
  const R = new ethers.Contract(router, C.RouterV8Native.abi, provider);
  ok((await R.token()) === ethers.ZeroAddress, 'router: native coin');
  for (let i = 0; i < 4; i++) ok((await R.pools(i)) === pools[i] && (await R.denominations(i)) === DENOMS[i], `router: pool ${i} and denomination ${DENOMS[i] / E18}`);
  ok((await R.MAX_NOTES()) === 32n && (await R.MAX_WITHDRAWALS()) === 16n, 'router: limits 32 notes per deposit, 16 per withdrawMany');

  // Real proofs for a one-leaf tree against pool 0's context, checked against the verifiers with read-only calls
  const sk = rnd(), vk = rnd();
  const P0 = new ethers.Contract(pools[0], C.PoolV81Native.abi, provider);
  const zeros = []; for (let l = 0; l < LEVELS8; l++) zeros.push(await P0.zeros(l));
  const ctx0 = await P0.ctx();
  const ext = { recipient: me, relayer: ethers.Wallet.createRandom().address, fee: E18 / 10n, paymentRef: ethers.hexlify(require('crypto').randomBytes(32)), destChainId: BigInt(chainId) };
  ok((await P0.extDataHash(extTupleV8(ext))) === extDataHashV8(ext), 'pool computes extDataHash as the SDK does');
  const wp = await withdrawProofV81({ sk, vk, leaf: 0, leaves: [commitmentV8(sk, vk)], zeros, ctx: ctx0, ext });
  ok(BigInt(wp.nullifierHash) !== nullifierV8(sk, ctx0), 'the V8.1 nullifier differs from the V8 formula (it depends on viewKey)');
  const V = new ethers.Contract(verifier, C.WithdrawVerifierV7.abi, provider);
  ok(await V.verifyProof(wp.pA, wp.pB, wp.pC, wp.pub), 'withdraw verifier V7 accepts a real withdraw_v7 proof');
  const V6 = new ethers.Contract(v8.verifiers.withdraw, C.WithdrawVerifierV6.abi, provider);
  ok(!(await V6.verifyProof(wp.pA, wp.pB, wp.pC, wp.pub)), '… and the V8 verifier (V6) rejects it');
  const ctx1 = await new ethers.Contract(pools[1], C.PoolV81Native.abi, provider).ctx();
  for (const [i, what, v] of [[2, 'pool (ctx of the 50 pool)', ctx1], [3, 'recipient', extDataHashV8({ ...ext, recipient: ethers.Wallet.createRandom().address })], [3, 'fee', extDataHashV8({ ...ext, fee: ext.fee * 2n })]]) {
    const bad = [...wp.pub]; bad[i] = v.toString();
    ok(!(await V.verifyProof(wp.pA, wp.pB, wp.pC, bad)), `… and rejects it for another ${what}`);
  }
  const nonce = rnd();
  const dl = await discloseLinkProofV81({ sk, vk, ctx: ctx0, nonce });
  const DL = new ethers.Contract(discloseLink, C.DiscloseLinkVerifierV2.abi, provider);
  ok(await DL.verifyProof(dl.pA, dl.pB, dl.pC, dl.pub) && BigInt(dl.pub[1]) === BigInt(wp.nullifierHash), 'disclose_link_v2 verifier accepts a real proof; its nullifier equals the withdrawal\'s');
  const badL = [...dl.pub]; badL[2] = ctx1.toString();
  ok(!(await DL.verifyProof(dl.pA, dl.pB, dl.pC, badL)), '… and rejects it for another pool');

  log('3. Public V8.1 entry (separate file; the demo entry is unchanged)');
  const id = dep.network.id || 'latheon-testnet';
  const v81 = {
    network: { id, chainId, rpcUrl: dep.network.rpcUrl, explorerUrl: dep.network.explorerUrl, poseidon },
    version: 'v8.1-native',
    verifiers: { withdraw: verifier, disclose: discloseV2, discloseLink },
    guardian: GUARDIAN_MODE === 'none' ? null : { ...v8.guardian, note: 'the V8 TimelockController (one key plus a delay, not a multisig)' },
    pools: DENOMS.map((d, i) => ({ id: `${id}:LTH-${d / E18}:v8.1`, network: id, version: 'v8.1-native', token: 'LTH', amount: Number(d / E18), address: pools[i], deployBlock: st.tx['PoolV81_' + d / E18].block })),
    routers: [{ id: `${id}:LTH:v8.1`, network: id, token: 'LTH', native: true, version: 'v8.1', address: router, deployBlock: st.tx.RouterV81.block }],
    build: { compiler: ART.compilerV8, settings: ART.settings, latheonCommit: ART.source.commit, circuits: Object.fromEntries(Object.entries(ART.source.circuits).filter(([k]) => /withdraw_v7|disclose_link_v2|disclose_v2/.test(k))) },
    deployTx: st.tx,
  };
  const out = path.join(OUT_DIR, 'latheon-deployments-v81.json');
  saveJson(out, v81);
  log('Written ' + out);
}

main().then(() => process.exit(0)).catch((e) => die((e && (e.shortMessage || e.message)) || String(e)));
