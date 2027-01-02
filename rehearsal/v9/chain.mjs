// A local chain becomes like the test chain: node chain.mjs upgrade (ArbOS 61, its prices) | funds ADDRESS. KEY and L3_RPC from run.sh.
import { createRequire } from 'node:module';
const { ethers } = createRequire(new URL('../../testnet/v9/x.js', import.meta.url))('ethers'), p = new ethers.JsonRpcProvider(process.env.L3_RPC, undefined, { cacheTimeout: -1 }), w = new ethers.Wallet(process.env.KEY, p), at = (a, abi) => new ethers.Contract('0x' + a.padStart(40, '0'), abi, w);
const sys = at('64', ['function arbOSVersion() view returns (uint256)']), own = at('70', ['function scheduleArbOSUpgrade(uint64,uint64)', 'function setMinimumL2BaseFee(uint256)', 'function setL1PricePerUnit(uint256)']);
// The price of data is what makes transactions on the test chain large: withdrawMany of two notes took 31 M gas there, 30.6 M of it for 1.1 KB of data.
await (await own.setMinimumL2BaseFee(100_000_000n)).wait(); await (await own.setL1PricePerUnit(ethers.parseUnits('170', 'gwei'))).wait(); await (await own.scheduleArbOSUpgrade(61, 0)).wait(); await (await w.sendTransaction({ to: w.address, value: 0 })).wait();
const v = Number(await sys.arbOSVersion()) - 55; console.log(`ArbOS ${v}, ${await p.send('web3_clientVersion', [])}`); process.exit(v === 61 ? 0 : 1);
