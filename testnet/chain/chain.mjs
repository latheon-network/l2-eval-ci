// Latheon test chain: Arbitrum L3 on Arbitrum Sepolia, gas paid in a test LTH token.
// Used by the CI rehearsal and on the testnet server.
//
//   node chain.mjs deploy   test LTH + fee token pricer on Arbitrum Sepolia, createRollup, node config
//   node chain.mjs fund     deposit test LTH into the L3 through the chain's own inbox (node must run)
//   node chain.mjs bridge   token bridge for other ERC-20s (node must run)
//   node chain.mjs batches  wait until the batch poster has posted to Arbitrum Sepolia
//   node chain.mjs withdraw withdraw test LTH from the L3 back to Arbitrum Sepolia and execute it there once the
//                           validator's assertion is confirmed (re-runnable: picks up a pending withdrawal)
//   node chain.mjs validator show the validator's balance and the rollup's latest confirmed assertion
//   node chain.mjs upgrade-info     node version, ArbOS version, module root of the rollup, force-inclusion delay; sends nothing
//   node chain.mjs wasm-root        sets the rollup's module root for ArbOS 61 (consensus-v61), through the chain's UpgradeExecutor
//   node chain.mjs wait-root        waits until the validator proves new blocks with that root (two assertions later); needed before arbos
//   node chain.mjs arbos            ArbOS 51 -> 61 at once. CANNOT BE UNDONE: refuses unless node and module root are ready and CONFIRM=61
//   node chain.mjs delay            force-inclusion delay of FORCE_DELAY_HOURS (default 12) instead of the SDK's 96 hours
//   node chain.mjs sweep    return the batch poster's and validator's leftover ETH to the deployer (rehearsal only)
//
// Env: DEPLOYER_KEY (funded on Arbitrum Sepolia, never printed), PARENT_RPC (recommended: a dedicated RPC),
//      CHAIN_NAME (default latheon-testnet), BATCH_MAX_DELAY (e.g. 30s; default: nitro's),
//      NODE_API (default eth,net,web3,arb), BATCH_POSTER_FUNDING (ETH, default 0.01), L3_DEPOSIT (LTH, default 10000),
//      VALIDATOR_FUNDING (ETH, default 0.01: gas for assertions plus the stake, which the node wraps into WETH itself),
//      CONFIRM_PERIOD_BLOCKS / MIN_ASSERTION_PERIOD_BLOCKS (parent-chain (L1) blocks, set at creation only; default the
//      SDK's testnet values: 150 = 30 min and 75 = 15 min), BOLD_FAST=1 (CI only: the validator reads the latest
//      parent-chain blocks instead of finalized ones and posts every 30 s), WITHDRAW_AMOUNT (LTH, default 10),
//      STATE_DIR / OUT_DIR (default ./secret and ./out).
// Private material goes to STATE_DIR (never committed or uploaded); public facts go to OUT_DIR/chain.json.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient, createWalletClient, http, parseEther, formatEther, parseAbi, defineChain, encodeFunctionData, getEventSelector,
} from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { arbitrumSepolia } from 'viem/chains';
import {
  prepareChainConfig, createRollupPrepareDeploymentParamsConfig, createRollup,
  prepareNodeConfig, createTokenBridge, createTokenBridgeFetchTokenBridgeContracts,
} from '@arbitrum/chain-sdk';
import { generateChainId, sanitizePrivateKey } from '@arbitrum/chain-sdk/utils';
import arbSdk from '@arbitrum/sdk';
import { ethers as ethers5 } from 'ethers';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SECRET = process.env.STATE_DIR || path.join(HERE, 'secret');
const OUT = process.env.OUT_DIR || path.join(HERE, 'out');
fs.mkdirSync(SECRET, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

const PARENT_RPC = process.env.PARENT_RPC || 'https://sepolia-rollup.arbitrum.io/rpc';
const L3_RPC = process.env.L3_RPC || 'http://127.0.0.1:8449';
const CHAIN_NAME = process.env.CHAIN_NAME || 'latheon-testnet';
// Test exchange rate for the fee token pricer: LTH per 1 ETH, 18 decimals. Arbitrary for a testnet.
const LTH_PER_ETH = parseEther('10000');
const BATCH_POSTER_FUNDING = parseEther(process.env.BATCH_POSTER_FUNDING || '0.01');
const L3_DEPOSIT = parseEther(process.env.L3_DEPOSIT || '10000'); // test LTH moved into the L3
const VALIDATOR_FUNDING = parseEther(process.env.VALIDATOR_FUNDING || '0.01');
const WITHDRAW_AMOUNT = parseEther(process.env.WITHDRAW_AMOUNT || '10');
const optBlocks = (k) => (process.env[k] ? BigInt(process.env[k]) : undefined);

// ConstantFeeTokenPricer from OffchainLabs/nitro-testnode scripts/ethcommands.ts (constructor(uint256 rate)).
const PRICER_BYTECODE = '0x60a0604052348015600e575f80fd5b506040516101c63803806101c68339818101604052810190602e9190606d565b8060808181525050506093565b5f80fd5b5f819050919050565b604f81603f565b81146058575f80fd5b50565b5f815190506067816048565b92915050565b5f60208284031215607f57607e603b565b5b5f608a84828501605b565b91505092915050565b6080516101166100b05f395f8181606a0152608f01526101165ff3fe6080604052348015600e575f80fd5b50600436106030575f3560e01c8063b8910a29146034578063e6aa216c14604e575b5f80fd5b603a6068565b6040516045919060c9565b60405180910390f35b6054608c565b604051605f919060c9565b60405180910390f35b7f000000000000000000000000000000000000000000000000000000000000000081565b5f7f0000000000000000000000000000000000000000000000000000000000000000905090565b5f819050919050565b60c38160b3565b82525050565b5f60208201905060da5f83018460bc565b9291505056fea2646970667358221220ee17f22614d853ccf8b3f854137f68f06ff92f9f71ba8b811d78b1313eead0c564736f6c634300081a0033';

const erc20Abi = parseAbi([
  'function approve(address,uint256) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
]);
const inboxAbi = parseAbi(['function depositERC20(uint256 amount) returns (uint256)']);
const seqInboxAbi = parseAbi(['function batchCount() view returns (uint256)']);

const statePath = path.join(SECRET, 'state.json');
const pubPath = path.join(OUT, 'chain.json');
const load = (p, d) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : d);
const save = (p, o) => fs.writeFileSync(p, JSON.stringify(o, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!process.env.DEPLOYER_KEY) throw new Error('DEPLOYER_KEY is not set');
/**
 * The public RPC of Arbitrum Sepolia is many nodes behind one address: some are a few blocks behind, and it limits requests. Questions that only such a
 * node would refuse are asked again. Transactions are never repeated here.
 */
const PASSING = /beyond current head|header not found|unknown block|block not found|missing trie node|too many requests|rate limit|\b(429|502|503|504)\b|timed? ?out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|network error|could not detect network|SERVER_ERROR/i;
const told = (e) => [e?.code, e?.status, e?.shortMessage, e?.message, e?.details, e?.body, e?.reason, e?.error?.message, e?.error?.body, e?.cause?.message, e?.cause?.code].filter(Boolean).join(' ');
async function again(f, { tries = 12, wait = 3000 } = {}) { for (let i = 1; ; i++) { try { return await f(); } catch (e) { if (i >= tries || !PASSING.test(told(e))) throw e; await sleep(wait); } } }
const patient = (url) => (config) => { const t = http(url, { retryCount: 5, retryDelay: 2000 })(config); return { ...t, request: (q) => (q.method === 'eth_sendRawTransaction' ? t.request(q) : again(() => t.request(q))) }; };
class PatientProvider extends ethers5.providers.StaticJsonRpcProvider { send(method, params) { return method === 'eth_sendRawTransaction' ? super.send(method, params) : again(() => super.send(method, params)); } }
/** A transaction that was sent is waited for by its hash only: the node that answers may not know it yet. */
async function parentReceipt(hash, minutes = 5) {
  for (const t0 = Date.now(); ;) { const rc = await parent.getTransactionReceipt({ hash }).catch((e) => { if (!/not be found|not found/i.test(told(e))) throw e; }); if (rc) return rc; if (Date.now() - t0 > minutes * 60_000) throw new Error(`no receipt for ${hash} after ${minutes} min; run the same command again`); await sleep(2000); }
}
const deployer = privateKeyToAccount(sanitizePrivateKey(process.env.DEPLOYER_KEY));
const parent = createPublicClient({ chain: arbitrumSepolia, transport: patient(PARENT_RPC) });
const parentWallet = createWalletClient({ account: deployer, chain: arbitrumSepolia, transport: patient(PARENT_RPC) });

async function send(label, p) {
  const hash = await p;
  const rc = await parentReceipt(hash);
  if (rc.status !== 'success') throw new Error(`${label} reverted: ${hash}`);
  log(`${label}: ${hash} (gas ${rc.gasUsed})`);
  return rc;
}

function l3Client(chainId) {
  const chain = defineChain({
    id: chainId, name: CHAIN_NAME, network: CHAIN_NAME,
    nativeCurrency: { name: 'Latheon test', symbol: 'LTH', decimals: 18 },
    rpcUrls: { default: { http: [L3_RPC] }, public: { http: [L3_RPC] } },
  });
  return createPublicClient({ chain, transport: http(L3_RPC) });
}

async function deploy() {
  const st = load(statePath, {});
  const pub = load(pubPath, { parentChain: 'Arbitrum Sepolia (421614)', txs: {} });
  const bal = await parent.getBalance({ address: deployer.address });
  log(`deployer ${deployer.address}, ${formatEther(bal)} ETH on Arbitrum Sepolia`);
  pub.deployer = deployer.address;
  pub.deployerBalanceStart = formatEther(bal);
  if (bal < parseEther('0.04')) throw new Error('need at least 0.04 ETH on Arbitrum Sepolia');

  // 1. test LTH (contracts/LatheonToken.sol from the repo, unchanged; mints 100M to the deployer)
  if (!st.token) {
    const art = JSON.parse(fs.readFileSync(path.join(HERE, 'artifacts', 'LatheonToken.json'), 'utf8'));
    const rc = await send('deploy test LTH', parentWallet.deployContract({ abi: art.abi, bytecode: art.bytecode, args: [deployer.address] }));
    st.token = rc.contractAddress; pub.txs.token = rc.transactionHash; save(statePath, st);
  }
  pub.feeToken = st.token;

  // 2. constant fee token pricer (required for a custom-gas-token Rollup chain)
  if (!st.pricer) {
    const rc = await send('deploy fee token pricer', parentWallet.deployContract({
      abi: parseAbi(['constructor(uint256 rate)']), bytecode: PRICER_BYTECODE, args: [LTH_PER_ETH],
    }));
    st.pricer = rc.contractAddress; pub.txs.pricer = rc.transactionHash; save(statePath, st);
  }
  pub.feeTokenPricer = st.pricer;
  pub.feeTokenPricerRate = `${formatEther(LTH_PER_ETH)} LTH per ETH (test value)`;

  // 3. keys for the batch poster and validator (generated here, kept in secret/ only)
  if (!st.batchPosterKey) { st.batchPosterKey = generatePrivateKey(); st.validatorKey = generatePrivateKey(); save(statePath, st); }
  const batchPoster = privateKeyToAccount(st.batchPosterKey).address;
  const validator = privateKeyToAccount(st.validatorKey).address;
  pub.batchPoster = batchPoster; pub.validator = validator;

  // 4. the rollup (Rollup mode: data posted to Arbitrum Sepolia, no DA committee)
  if (!st.core) {
    const chainId = generateChainId();
    const chainConfig = prepareChainConfig({ chainId, arbitrum: { InitialChainOwner: deployer.address, DataAvailabilityCommittee: false } });
    const config = createRollupPrepareDeploymentParamsConfig(parent, {
      chainId: BigInt(chainId), owner: deployer.address, chainConfig, baseStake: parseEther('0.0001'),
      ...(optBlocks('CONFIRM_PERIOD_BLOCKS') !== undefined && { confirmPeriodBlocks: optBlocks('CONFIRM_PERIOD_BLOCKS') }),
      ...(optBlocks('MIN_ASSERTION_PERIOD_BLOCKS') !== undefined && { minimumAssertionPeriod: optBlocks('MIN_ASSERTION_PERIOD_BLOCKS') }),
    });
    log(`confirm period ${config.confirmPeriodBlocks} parent-chain blocks, minimum assertion period ${config.minimumAssertionPeriod}`);
    st.confirmPeriodBlocks = config.confirmPeriodBlocks.toString();
    log(`createRollup: chainId ${chainId}, stake token ${config.stakeToken}`);
    const res = await createRollup({
      params: { config, batchPosters: [batchPoster], validators: [validator], nativeToken: st.token, feeTokenPricer: st.pricer },
      account: deployer, parentChainPublicClient: parent,
    });
    st.chainId = chainId; st.chainConfig = chainConfig; st.stakeToken = config.stakeToken;
    st.core = res.coreContracts; save(statePath, st);
    pub.txs.createRollup = res.transactionReceipt.transactionHash;
  }
  pub.chainId = st.chainId; pub.coreContracts = st.core;
  if (st.confirmPeriodBlocks) pub.confirmPeriodBlocks = st.confirmPeriodBlocks;

  // 5. fund the batch poster and the validator (gas on Arbitrum Sepolia; the validator also bonds 0.0001 in WETH)
  const bpBal = await parent.getBalance({ address: batchPoster });
  if (bpBal < BATCH_POSTER_FUNDING / 2n) {
    const rc = await send('fund batch poster', parentWallet.sendTransaction({ to: batchPoster, value: BATCH_POSTER_FUNDING }));
    pub.txs.fundBatchPoster = rc.transactionHash;
  }
  const vBal = await parent.getBalance({ address: validator });
  if (vBal < VALIDATOR_FUNDING / 2n) {
    const rc = await send('fund validator', parentWallet.sendTransaction({ to: validator, value: VALIDATOR_FUNDING }));
    pub.txs.fundValidator = rc.transactionHash;
  }

  // 6. node config (contains the batch poster and validator keys: secret/ only)
  const nodeConfig = prepareNodeConfig({
    chainName: CHAIN_NAME, chainConfig: st.chainConfig, coreContracts: st.core,
    batchPosterPrivateKey: st.batchPosterKey, validatorPrivateKey: st.validatorKey, stakeToken: st.stakeToken,
    parentChainId: arbitrumSepolia.id, parentChainRpcUrl: PARENT_RPC,
  });
  if (process.env.BATCH_MAX_DELAY) nodeConfig.node['batch-poster']['max-delay'] = process.env.BATCH_MAX_DELAY;
  // validator: MakeNodes posts assertions (BoLD); the block validator re-executes the chain before anything is asserted
  nodeConfig.node['block-validator'] = { enable: true };
  nodeConfig.node.bold = { 'auto-deposit': true, 'auto-increase-allowance': true };
  if (process.env.BOLD_FAST) {
    Object.assign(nodeConfig.node.bold, { 'rpc-block-number': 'latest', 'assertion-posting-interval': '30s', 'assertion-confirming-interval': '30s',
      'minimum-gap-to-parent-assertion': '30s', 'state-provider-config': { 'check-batch-finality': false } });
  }
  nodeConfig.http.api = (process.env.NODE_API || 'eth,net,web3,arb').split(',');
  save(path.join(SECRET, 'node-config.json'), nodeConfig);
  fs.writeFileSync(path.join(OUT, 'chain.env'), `CHAIN_ID=${st.chainId}\nCHAIN_NAME=${CHAIN_NAME}\n`);
  fs.writeFileSync(path.join(SECRET, 'mask.txt'), st.batchPosterKey + '\n' + st.validatorKey + '\n');
  save(pubPath, pub);
  log(`deployed: chainId ${st.chainId}, rollup ${st.core.rollup}`);
}

async function waitL3(l3) {
  for (let i = 0; i < 90; i++) {
    try { return await l3.getBlockNumber(); } catch { await sleep(5000); }
  }
  throw new Error('L3 node RPC did not come up');
}

async function fund() {
  const st = load(statePath, {}); const pub = load(pubPath, {});
  const l3 = l3Client(st.chainId);
  log(`L3 block ${await waitL3(l3)}`);
  // The node takes a deposit from the parent inbox only once that parent block is final (tens of minutes on
  // Arbitrum Sepolia), so a re-run must not deposit again: skip when already funded, keep waiting on a pending one.
  const now = await l3.getBalance({ address: deployer.address });
  if (!st.deposit && now >= L3_DEPOSIT) { log(`already funded on L3: ${formatEther(now)} LTH`); return; }
  if (!st.deposit) {
    const allowance = await parent.readContract({ address: st.token, abi: erc20Abi, functionName: 'allowance', args: [deployer.address, st.core.inbox] });
    if (allowance < L3_DEPOSIT) {
      await send('approve inbox for test LTH', parentWallet.writeContract({ address: st.token, abi: erc20Abi, functionName: 'approve', args: [st.core.inbox, L3_DEPOSIT] })); // ERC20Inbox pulls the fee token
    }
    const rc = await send('depositERC20 into L3', parentWallet.writeContract({ address: st.core.inbox, abi: inboxAbi, functionName: 'depositERC20', args: [L3_DEPOSIT] }));
    st.deposit = { tx: rc.transactionHash, before: now.toString(), sentAt: Date.now() }; save(statePath, st);
  } else {
    log(`waiting for the earlier deposit ${st.deposit.tx}`);
  }
  pub.txs = pub.txs || {}; pub.txs.depositERC20 = st.deposit.tx; save(pubPath, pub);
  const before = BigInt(st.deposit.before);
  const t0 = st.deposit.sentAt || Date.now();
  const timeoutMin = Number(process.env.FUND_TIMEOUT_MIN || 90);
  for (;;) {
    const b = await l3.getBalance({ address: deployer.address });
    if (b >= before + L3_DEPOSIT) {
      pub.depositArrivalSeconds = Math.round((Date.now() - t0) / 1000);
      log(`deposit arrived on L3 after ${pub.depositArrivalSeconds}s: balance ${formatEther(b)} LTH`);
      delete st.deposit; save(statePath, st);
      break;
    }
    if (Date.now() - t0 > timeoutMin * 60_000) throw new Error(`deposit did not arrive on the L3 within ${timeoutMin} minutes; run the same command again to keep waiting (it will not deposit twice)`);
    await sleep(10_000);
  }
  save(pubPath, pub);
}

async function bridge() {
  const st = load(statePath, {}); const pub = load(pubPath, {});
  const l3 = l3Client(st.chainId);
  await waitL3(l3);
  let contracts;
  try {
    const res = await createTokenBridge({
      rollupOwner: deployer.address, rollupAddress: st.core.rollup,
      rollupDeploymentBlockNumber: BigInt(st.core.deployedAtBlockNumber),
      account: deployer, nativeTokenAddress: st.token,
      parentChainPublicClient: parent, orbitChainPublicClient: l3,
    });
    pub.txs.createTokenBridge = res.transactionReceipt.transactionHash;
    contracts = res.tokenBridgeContracts;
  } catch (e) {
    // public RPCs sometimes do not see a just-sent tx yet; the deployment may still have gone through
    log(`createTokenBridge reported: ${e?.shortMessage || e?.message}; looking up the deployment instead`);
    for (let i = 0; i < 30 && !contracts; i++) {
      await sleep(10_000);
      try {
        const c = await createTokenBridgeFetchTokenBridgeContracts({ inbox: st.core.inbox, parentChainPublicClient: parent });
        if (c?.orbitChainContracts?.router && !/^0x0+$/.test(c.orbitChainContracts.router)) contracts = c;
      } catch { /* not deployed yet */ }
    }
    if (!contracts) throw new Error('token bridge deployment not found on the parent chain');
  }
  pub.tokenBridge = contracts;
  const router = contracts.orbitChainContracts.router;
  let code;
  for (let i = 0; i < 60; i++) { // retryables create the child-side contracts
    code = await l3.getBytecode({ address: router });
    if (code && code !== '0x') break;
    await sleep(10_000);
  }
  pub.tokenBridgeChildRouterHasCode = !!code && code !== '0x';
  log(`token bridge: L3 router ${router}, code present: ${pub.tokenBridgeChildRouterHasCode}`);
  save(pubPath, pub);
  if (!pub.tokenBridgeChildRouterHasCode) process.exitCode = 1;
}

async function batches() {
  const st = load(statePath, {}); const pub = load(pubPath, {});
  const read = () => parent.readContract({ address: st.core.sequencerInbox, abi: seqInboxAbi, functionName: 'batchCount' });
  const start = await read();
  log(`sequencer inbox batchCount ${start}`);
  const t0 = Date.now();
  let n = start;
  while (n <= 1n && Date.now() - t0 < 10 * 60_000) { await sleep(15_000); n = await read(); }
  pub.batchCount = n.toString();
  pub.batchesPosted = n > 1n; // batch 0 is created with the rollup
  log(`batchCount ${n}${pub.batchesPosted ? ' (batch poster is posting to Arbitrum Sepolia)' : ' (no batch posted yet)'}`);
  save(pubPath, pub);
  if (!pub.batchesPosted) process.exitCode = 1;
}

const rollupAbi = parseAbi([
  'function latestConfirmed() view returns (bytes32)',
  'function isValidator(address) view returns (bool)',
  'function confirmPeriodBlocks() view returns (uint64)',
]);
const wethAbi = parseAbi(['function balanceOf(address) view returns (uint256)']);

async function validator() {
  const st = load(statePath, {}); const pub = load(pubPath, {});
  const v = privateKeyToAccount(st.validatorKey).address;
  const [eth, weth, allowed, confirmed, period] = await Promise.all([
    parent.getBalance({ address: v }),
    parent.readContract({ address: st.stakeToken, abi: wethAbi, functionName: 'balanceOf', args: [v] }),
    parent.readContract({ address: st.core.rollup, abi: rollupAbi, functionName: 'isValidator', args: [v] }),
    parent.readContract({ address: st.core.rollup, abi: rollupAbi, functionName: 'latestConfirmed' }),
    parent.readContract({ address: st.core.rollup, abi: rollupAbi, functionName: 'confirmPeriodBlocks' }),
  ]);
  log(`validator ${v}: ${formatEther(eth)} ETH, ${formatEther(weth)} WETH in the wallet (the bond, once posted, sits in the rollup), allowed by the rollup: ${allowed}`);
  log(`rollup ${st.core.rollup}: confirm period ${period} parent-chain blocks, latest confirmed assertion ${confirmed}`);
  pub.validatorAllowed = allowed; pub.confirmPeriodBlocks = period.toString(); save(pubPath, pub);
  if (!allowed) process.exitCode = 1;
}

// Withdraw test LTH from the L3 to the deployer on Arbitrum Sepolia: ArbSys.withdrawEth on the L3 (LTH is the native
// coin there), then, once the validator's assertion covering it is confirmed, Outbox.executeTransaction on the parent
// chain releases the same amount of the LTH token from the bridge. Re-runnable: a pending withdrawal is picked up.
async function withdraw() {
  const st = load(statePath, {}); const pub = load(pubPath, {});
  const timeoutMin = Number(process.env.WITHDRAW_TIMEOUT_MIN || 150);
  const l3 = l3Client(st.chainId);
  await waitL3(l3);
  if (!st.withdrawal) {
    const w3 = createWalletClient({ account: deployer, chain: l3.chain, transport: http(L3_RPC) });
    const hash = await w3.writeContract({
      address: '0x0000000000000000000000000000000000000064', abi: parseAbi(['function withdrawEth(address destination) payable returns (uint256)']),
      functionName: 'withdrawEth', args: [deployer.address], value: WITHDRAW_AMOUNT,
    });
    const rc = await l3.waitForTransactionReceipt({ hash });
    if (rc.status !== 'success') throw new Error('withdrawEth reverted on the L3: ' + hash);
    st.withdrawal = { l3Tx: hash, amount: WITHDRAW_AMOUNT.toString(), at: Date.now() }; save(statePath, st);
    log(`L3 withdrawal of ${formatEther(WITHDRAW_AMOUNT)} LTH sent: ${hash}`);
  } else log(`pending L3 withdrawal ${st.withdrawal.l3Tx}`);
  pub.withdrawal = { l3Tx: st.withdrawal.l3Tx, amount: formatEther(BigInt(st.withdrawal.amount)) };

  arbSdk.registerCustomArbitrumNetwork({
    name: CHAIN_NAME, chainId: st.chainId, parentChainId: arbitrumSepolia.id, isTestnet: true, isCustom: true, isBold: true,
    confirmPeriodBlocks: Number(st.confirmPeriodBlocks || 150), nativeToken: st.token,
    ethBridge: { bridge: st.core.bridge, inbox: st.core.inbox, sequencerInbox: st.core.sequencerInbox, outbox: st.core.outbox, rollup: st.core.rollup },
  }, { throwIfAlreadyRegistered: false });
  const childProvider = new ethers5.providers.StaticJsonRpcProvider(L3_RPC);
  const parentSigner = new ethers5.Wallet(sanitizePrivateKey(process.env.DEPLOYER_KEY), new PatientProvider(PARENT_RPC));
  const receipt = new arbSdk.ChildTransactionReceipt(await childProvider.getTransactionReceipt(st.withdrawal.l3Tx));
  const [msg] = await receipt.getChildToParentMessages(parentSigner);
  if (!msg) throw new Error('no outgoing message in ' + st.withdrawal.l3Tx);
  const S = arbSdk.ChildToParentMessageStatus;
  const t0 = Date.now();
  // one look may need several answers from different nodes; whatever goes wrong in it, the next look starts afresh until the time is up
  let bad = 0; const look = async () => { try { const s = await msg.status(childProvider); bad = 0; return s; } catch (e) { if (++bad >= 10) throw e; log('could not look this time: ' + told(e).slice(0, 160)); return S.UNCONFIRMED; } };
  let status = await look();
  while (status === S.UNCONFIRMED) {
    if (Date.now() - t0 > timeoutMin * 60_000) throw new Error(`not confirmed within ${timeoutMin} min (still waiting for the validator's assertion); run again later`);
    log(`waiting for the assertion to be posted and confirmed (${Math.round((Date.now() - st.withdrawal.at) / 60_000)} min since the withdrawal)`);
    await sleep(60_000);
    status = await look();
  }
  pub.withdrawal.minutesUntilExecutable = Math.round((Date.now() - st.withdrawal.at) / 60_000);
  if (status === S.CONFIRMED) {
    const before = await parent.readContract({ address: st.token, abi: erc20Abi, functionName: 'balanceOf', args: [deployer.address] });
    const tx = await msg.execute(childProvider);
    const rc = await parentReceipt(tx.hash); if (rc.status !== 'success') throw new Error('the execution reverted: ' + tx.hash);
    const balance = () => parent.readContract({ address: st.token, abi: erc20Abi, functionName: 'balanceOf', args: [deployer.address] });
    let after = await balance(); for (let i = 0; i < 20 && after === before; i++) { await sleep(3000); after = await balance(); }   // a node that is behind still shows the old balance
    pub.withdrawal.parentTx = rc.transactionHash;
    pub.withdrawal.parentReceived = formatEther(after - before);
    log(`executed on Arbitrum Sepolia: ${rc.transactionHash}; the deployer received ${formatEther(after - before)} test LTH`);
    if (after - before !== BigInt(st.withdrawal.amount)) process.exitCode = 1;
  } else log('the withdrawal was already executed');
  pub.withdrawal.executed = true;
  delete st.withdrawal; save(statePath, st);
  save(pubPath, pub);
}

async function sweep() {
  const st = load(statePath, {}); const pub = load(pubPath, {});
  if (!st.batchPosterKey) return;
  const gasPrice = await parent.getGasPrice();
  const fee = gasPrice * 2n * 300_000n; // generous: Arbitrum gas limits include the L1 component
  for (const [label, key] of [['batch poster', st.batchPosterKey], ['validator', st.validatorKey]]) {
    const acct = privateKeyToAccount(key);
    const w = createWalletClient({ account: acct, chain: arbitrumSepolia, transport: http(PARENT_RPC) });
    const bal = await parent.getBalance({ address: acct.address });
    if (bal > fee) {
      const hash = await w.sendTransaction({ to: deployer.address, value: bal - fee, gas: 300_000n, maxFeePerGas: gasPrice * 2n, maxPriorityFeePerGas: 0n });
      await parentReceipt(hash);
      log(`swept ${formatEther(bal - fee)} ETH from the ${label} back to the deployer: ${hash}`);
      pub.txs['sweep ' + label] = hash;
    }
  }
  pub.deployerBalanceEnd = formatEther(await parent.getBalance({ address: deployer.address }));
  save(pubPath, pub);
}

// ---- the upgrade to ArbOS 61 (rehearsed: rehearsal/arbos61/README.md). Order: new node image, wasm-root, wait-root, restart of the node, arbos, delay.
const ROOT_V61 = '0xc10cd7ec6acaf1c441a3f6bd0900ad20f15855ba775a96f1939118cbc629dc97';   // consensus-v61, from Nitro's Dockerfile and docs.arbitrum.io
const upAbi = parseAbi(['function wasmModuleRoot() view returns (bytes32)', 'function setWasmModuleRoot(bytes32)', 'function maxTimeVariation() view returns (uint256,uint256,uint256,uint256)',
  'function setMaxTimeVariation((uint256 delayBlocks,uint256 futureBlocks,uint256 delaySeconds,uint256 futureSeconds))', 'function executeCall(address target, bytes data) payable',
  'function arbOSVersion() view returns (uint256)', 'function scheduleArbOSUpgrade(uint64 newVersion, uint64 timestamp)']);
// An assertion is proven with the root its PARENT recorded when it was created (RollupCore, configData). So after setWasmModuleRoot the next assertion still
// belongs to the old root and only the one after it to the new root. A node takes its root from there too (nitro v3.13.0, resolveWasmModuleRoot). ArbOS 61
// blocks before that point cannot be proven by the old root: the validator fails and the whole node stops, as the rehearsal of 1 January 2027 showed.
const ASSERTION_CREATED = getEventSelector('AssertionCreated(bytes32,bytes32,((bytes32,bytes32,(bytes32,uint256,address,uint64,uint64)),((bytes32[2],uint64[2]),uint8,bytes32),((bytes32[2],uint64[2]),uint8,bytes32)),bytes32,uint256,bytes32,uint256,address,uint64)');
const stakeAbi = parseAbi(['function latestStakedAssertion(address) view returns (bytes32)', 'function getAssertionCreationBlockForLogLookup(bytes32) view returns (uint256)']);
async function provingRoot(st, rollupRoot) {
  const rollup = { address: st.core.rollup, abi: stakeAbi }, staked = await parent.readContract({ ...rollup, functionName: 'latestStakedAssertion', args: [privateKeyToAccount(st.validatorKey).address] });
  if (/^0x0+$/.test(staked)) return { proving: rollupRoot, next: rollupRoot, staked: null };
  const at = '0x' + (await parent.readContract({ ...rollup, functionName: 'getAssertionCreationBlockForLogLookup', args: [staked] })).toString(16), [ev] = await parent.request({ method: 'eth_getLogs', params: [{ address: st.core.rollup, fromBlock: at, toBlock: at, topics: [ASSERTION_CREATED, staked] }] }).then(async (l) => { for (let i = 0; i < 10 && !l.length; i++) { await sleep(3000); l = await parent.request({ method: 'eth_getLogs', params: [{ address: st.core.rollup, fromBlock: at, toBlock: at, topics: [ASSERTION_CREATED, staked] }] }); } return l; });
  if (!ev) throw new Error(`no AssertionCreated event for ${staked}`); const word = (i) => '0x' + ev.data.slice(2 + 64 * i, 66 + 64 * i);
  return { proving: /^0x0+$/.test(ev.topics[2]) ? rollupRoot : word(2), next: word(21), staked };   // word 2: the parent's root; word 21: the root recorded now, for its children
}
async function upgradeState() {
  const st = load(statePath, {}), l3 = l3Client(st.chainId); await waitL3(l3);
  const [client, arbos, root, time] = await Promise.all([l3.request({ method: 'web3_clientVersion' }), l3.readContract({ address: '0x0000000000000000000000000000000000000064', abi: upAbi, functionName: 'arbOSVersion' }),
    parent.readContract({ address: st.core.rollup, abi: upAbi, functionName: 'wasmModuleRoot' }), parent.readContract({ address: st.core.sequencerInbox, abi: upAbi, functionName: 'maxTimeVariation' })]);
  const v = /v(\d+)\.(\d+)\.(\d+)/.exec(client) || [], node = (Number(v[1]) * 1e6 + Number(v[2]) * 1e3 + Number(v[3])) || 0;
  const proof = await provingRoot(st, root);
  return { st, l3, client, proof, arbos: Number(arbos) - 55, root, time, nodeReady: node >= 3011003 };   // ArbSys counts from 55
}
async function upgradeInfo() {
  const u = await upgradeState();
  log(`node ${u.client}${u.nodeReady ? '' : ' (ArbOS 61 needs v3.11.3 or newer)'}`); log(`ArbOS ${u.arbos}, block ${await u.l3.getBlockNumber()}`); log(`module root ${u.root}${u.root === ROOT_V61 ? ' (consensus-v61)' : ''}`);
  log(`the validator proves with ${u.proof.proving === ROOT_V61 ? 'consensus-v61' : u.proof.proving}, the next assertion with ${u.proof.next === ROOT_V61 ? 'consensus-v61' : u.proof.next}`);
  log(`force-inclusion delay ${Number(u.time[2]) / 3600} h and ${u.time[0]} parent (L1) blocks, future ${u.time[3]} s and ${u.time[1]} blocks`);
  const pub = load(pubPath, {}); pub.upgrade = { node: u.client, arbos: u.arbos, moduleRoot: u.root, provingRoot: u.proof.proving, forceDelayHours: Number(u.time[2]) / 3600 }; save(pubPath, pub);
}
/** The rollup contracts belong to the UpgradeExecutor; the deployer may call through it. Tried first without sending. */
async function executor(label, st, target, functionName, args) {
  const call = { address: st.core.upgradeExecutor, abi: upAbi, functionName: 'executeCall', args: [target, encodeFunctionData({ abi: upAbi, functionName, args })], account: deployer };
  await parent.simulateContract(call); return send(label, parentWallet.writeContract(call));
}
async function wasmRoot() {
  const u = await upgradeState(); if (u.root === ROOT_V61) return log('the module root is consensus-v61 already');
  if (!u.nodeReady) throw new Error(`node ${u.client}: replace the node image first, an older node has no machine for the new root and its validator would stop`);
  log(`module root now: ${u.root} (the way back: the same call with this value, possible until ArbOS 61)`); const st = u.st; st.moduleRootBefore ??= u.root; save(statePath, st);
  const pub = load(pubPath, {}), rc = await executor('setWasmModuleRoot', st, st.core.rollup, 'setWasmModuleRoot', [ROOT_V61]); pub.txs = { ...pub.txs, wasmModuleRoot: rc.transactionHash }; save(pubPath, pub); await upgradeInfo();
}
/** Needs two assertions, and each needs a new batch, so a quiet chain gets a transaction of nothing to itself now and then. */
async function waitRoot() {
  const t0 = Date.now(), limit = Number(process.env.ROOT_TIMEOUT_MIN || 360), every = Number(process.env.ROOT_POLL_SECONDS || 120); let last = null;
  for (;;) {
    const u = await upgradeState(); if (u.root !== ROOT_V61) throw new Error('run wasm-root first'); if (u.proof.proving === ROOT_V61) { log(`ready after ${Math.round((Date.now() - t0) / 60_000)} min: assertion ${u.proof.staked} was proven with consensus-v61`); log('now restart the node, so that it takes the new root at once: docker compose restart nitro'); return upgradeInfo(); }
    if (u.proof.staked !== last) { last = u.proof.staked; log(u.proof.next === ROOT_V61 ? 'one more assertion to go: the latest one records consensus-v61 for the next' : 'two assertions to go'); }
    if (Date.now() - t0 > limit * 60_000) throw new Error(`not ready after ${limit} min; nothing is broken, run it again`);
    const w = createWalletClient({ account: deployer, chain: u.l3.chain, transport: http(L3_RPC) }); await u.l3.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: deployer.address, value: 0n }) }); await sleep(every * 1000);
  }
}
async function arbos() {
  const u = await upgradeState(); if (u.arbos === 61) return log('the chain runs ArbOS 61 already');
  if (u.arbos !== 51) throw new Error(`the chain runs ArbOS ${u.arbos}; this step was rehearsed from 51 only`); if (!u.nodeReady) throw new Error('replace the node image first'); if (u.root !== ROOT_V61) throw new Error('run wasm-root first: without it the validator cannot confirm a single block after the upgrade');
  if (u.proof.proving !== ROOT_V61) throw new Error('run wait-root first: the validator still proves with the old root, and ArbOS 61 blocks would stop it and the node');
  if (process.env.CONFIRM !== '61') throw new Error('an ArbOS upgrade cannot be undone. Everything is ready; run it with CONFIRM=61');
  const w = createWalletClient({ account: deployer, chain: u.l3.chain, transport: http(L3_RPC) }), hash = await w.writeContract({ address: '0x0000000000000000000000000000000000000070', abi: upAbi, functionName: 'scheduleArbOSUpgrade', args: [61n, 0n] }), rc = await u.l3.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error('scheduleArbOSUpgrade reverted: ' + hash); await u.l3.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: deployer.address, value: 0n }) });   // the new version starts with the next block
  const now = await upgradeState(); log(`ArbOS ${now.arbos} since block ${rc.blockNumber + 1n}, ${hash}`); const pub = load(pubPath, {}); pub.arbosUpgrade = { tx: hash, block: Number(rc.blockNumber) }; save(pubPath, pub); if (now.arbos !== 61) process.exitCode = 1; await upgradeInfo();
}
async function delay() {
  const hours = Number(process.env.FORCE_DELAY_HOURS || 12); if (!(hours >= 6 && hours <= 96)) throw new Error('FORCE_DELAY_HOURS must be between 6 and 96');
  const u = await upgradeState(), seconds = BigInt(hours * 3600), blocks = seconds / 12n;   // block.number on Arbitrum Sepolia is Ethereum Sepolia's, one in 12 s
  if (u.time[2] === seconds && u.time[0] === blocks) return log(`the delay is ${hours} h already`);
  const rc = await executor('setMaxTimeVariation', u.st, u.st.core.sequencerInbox, 'setMaxTimeVariation', [{ delayBlocks: blocks, futureBlocks: u.time[1], delaySeconds: seconds, futureSeconds: u.time[3] }]); const pub = load(pubPath, {}); pub.txs = { ...pub.txs, forceDelay: rc.transactionHash }; save(pubPath, pub); await upgradeInfo();
}

const cmd = process.argv[2];
const fn = { deploy, fund, bridge, batches, withdraw, validator, sweep, 'upgrade-info': upgradeInfo, 'wasm-root': wasmRoot, 'wait-root': waitRoot, arbos, delay }[cmd];
if (!fn) { console.error('usage: node chain.mjs deploy|fund|bridge|batches|withdraw|validator|upgrade-info|wasm-root|wait-root|arbos|delay|sweep'); process.exit(2); }
fn().then(() => process.exit(process.exitCode || 0)).catch((e) => { console.error(e?.shortMessage || e?.message || e); process.exit(1); });
