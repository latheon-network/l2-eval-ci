// Writes the node config this folder would make for a new chain, with throw-away keys and made-up addresses, to check that a node image accepts
// every setting before anything is spent. Usage: node config-check.mjs OUT_FILE. Keep the settings in step with deploy() in chain.mjs.
import fs from 'node:fs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { prepareChainConfig, prepareNodeConfig } from '@arbitrum/chain-sdk';
const a = (n) => '0x' + String(n).padStart(40, '1'), owner = privateKeyToAccount(generatePrivateKey()).address;
const core = Object.fromEntries(['rollup', 'nativeToken', 'inbox', 'outbox', 'rollupEventInbox', 'challengeManager', 'adminProxy', 'sequencerInbox', 'bridge', 'upgradeExecutor', 'validatorUtils', 'validatorWalletCreator'].map((k, i) => [k, a(i + 10)]));
const c = prepareNodeConfig({ chainName: 'latheon-testnet', chainConfig: prepareChainConfig({ chainId: 60531373273, arbitrum: { InitialChainOwner: owner, DataAvailabilityCommittee: false } }), coreContracts: { ...core, deployedAtBlockNumber: 1 },
  batchPosterPrivateKey: generatePrivateKey(), validatorPrivateKey: generatePrivateKey(), stakeToken: a(99), parentChainId: 421614, parentChainRpcUrl: 'http://127.0.0.1:1' });
c.node['batch-poster']['max-delay'] = '30s'; c.node['block-validator'] = { enable: true }; c.node.bold = { 'auto-deposit': true, 'auto-increase-allowance': true, 'rpc-block-number': 'latest', 'assertion-posting-interval': '30s', 'assertion-confirming-interval': '30s', 'minimum-gap-to-parent-assertion': '30s', 'state-provider-config': { 'check-batch-finality': false } };
c.http.api = ['eth', 'net', 'web3', 'arb']; fs.writeFileSync(process.argv[2], JSON.stringify(c, null, 1), { mode: 0o644 });
