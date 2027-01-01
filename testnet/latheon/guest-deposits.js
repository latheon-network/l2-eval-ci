'use strict';
/*
 * Guest wallets for first-time testers: makes GUEST_COUNT (1000) private notes of GUEST_LTH (1000) LTH, each under its own
 * master key. The relayer gives one key to a visitor who asks for a test wallet (POST /relay/api/guest).
 *   ./latheon-cmd.sh guest-deposits            make them, or go on where the last run stopped; safe to run again
 *   GUEST_COUNT=2000 ./latheon-cmd.sh guest-deposits     later: 1000 more, after the first ones
 *
 * All keys come from one random seed in GUEST_FILE (relayer/secret/guests.json, never published). The seed is saved before
 * the first deposit, and the number of finished deposits after every transaction. Before each transaction the pool itself is
 * asked which of the notes it already has, so a stopped run neither pays twice nor leaves a hole.
 * Whoever holds the seed can spend every guest note that is still unspent. Test coins only.
 */
const fs = require('fs'), path = require('path'), crypto = require('crypto'), { poseidon4 } = require('poseidon-lite');
const { ethers, ART, E18, OUT_DIR, env, log, die, retry, connect, loadJson } = require('./lib');
const { commitmentV8 } = require('./zk');
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
/** Same formula as testnet/relayer/guest.js. */
const masterOf = (seed, i) => BigInt(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['string', 'bytes32', 'uint256'], ['latheon.guest', seed, i]))) % FIELD;

async function main() {
  const v81 = loadJson(path.join(OUT_DIR, 'latheon-deployments-v81.json'), null); if (!v81) die('run deploy-v81-pools first');
  const FILE = env('GUEST_FILE', '/guest/guests.json'), count = Number(env('GUEST_COUNT', '1000')), lth = Number(env('GUEST_LTH', '1000'));
  if (!Number.isInteger(count) || count < 1 || count > 20000) die('GUEST_COUNT: 1 to 20000');
  const { provider, wallet, me, chainId } = await connect(); if (chainId !== v81.network.chainId) die(`RPC chain ${chainId} is not the deployed chain ${v81.network.chainId}`);
  const entry = v81.pools.find((p) => p.amount === lth); if (!entry) die(`there is no pool of ${lth} LTH; there are ${v81.pools.map((p) => p.amount).join(', ')}`);
  const router = v81.routers[0].address;
  let g = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : null;
  if (g && (g.chainId !== chainId || g.router !== router || g.amount !== lth)) die('the guest file belongs to another chain, router or amount; it is not changed');
  if (!g) g = { chainId, router, amount: lth, seed: ethers.hexlify(crypto.randomBytes(32)), count: 0 };
  const save = () => { const t = FILE + '.tmp'; fs.writeFileSync(t, JSON.stringify(g) + '\n', { mode: 0o600 }); try { fs.chownSync(t, 1000, 1000); } catch (e) { log('   owner not changed: ' + e.message); } fs.renameSync(t, FILE); };
  save();
  const pool = new ethers.Contract(entry.address, ART.contracts.PoolV81Native.abi, wallet), R = new ethers.Contract(router, ART.contracts.RouterV81Native.abi, wallet);
  // The router splits a sum into the largest notes, so several notes of one size fit one deposit only below the next size.
  const next = Math.min(...v81.pools.map((p) => p.amount).filter((a) => a > lth)), group = Number.isFinite(next) ? Math.max(1, Math.min(16, Math.ceil(next / lth) - 1)) : 16;
  const todo = count - g.count, have = await retry(() => provider.getBalance(me), 'balance');
  log(`Deployer ${me}, balance ${ethers.formatEther(have)} LTH. Ready: ${g.count} guest notes of ${lth} LTH; to make: ${Math.max(0, todo)}`);
  if (todo <= 0) return log('Nothing to do.');
  const need = BigInt(todo) * BigInt(lth) + 20n; if (have < need * E18) die(`${need} LTH are needed. Nothing was sent. Choose a smaller GUEST_COUNT, for example GUEST_COUNT=${g.count + Number(have / E18 - 20n > 0n ? (have / E18 - 20n) / BigInt(lth) : 0n)}`);
  const t0 = Date.now(); let made = 0;
  while (g.count < count) {
    const ids = Array.from({ length: Math.min(group, count - g.count) }, (_, i) => g.count + i);
    const notes = ids.map((i) => { const m = masterOf(g.seed, i), k = (r) => poseidon4([m, BigInt(chainId), 0n, r]); return commitmentV8(k(1n), k(2n)); });
    const there = await Promise.all(notes.map((c) => retry(() => pool.commitments(c), 'note'))), missing = notes.filter((_, i) => !there[i]);
    if (missing.length) {
      const sum = BigInt(missing.length) * BigInt(lth) * E18, rc = await (await R.deposit(sum, missing, { value: sum })).wait(); if (!rc || rc.status !== 1) die('a deposit was refused; run the command again');
      for (const c of missing) if (!(await retry(() => pool.commitments(c), 'note'))) die('a note is not in its pool; stopped');
      made += missing.length;
    }
    g.count += ids.length; save();
    if (g.count % 40 < group || g.count === count) log(`   ${g.count} of ${count}`);
  }
  log(`Done: ${made} notes made in ${Math.round((Date.now() - t0) / 1000)} s. Spent with gas: ${ethers.formatEther(have - (await provider.getBalance(me)))} LTH. The relayer sees them at once.`);
}
module.exports = { masterOf };
if (require.main === module) main().then(() => process.exit(0)).catch((e) => die((e && (e.shortMessage || e.message)) || String(e)));
