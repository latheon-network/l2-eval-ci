// Test wallets for first-time visitors of the V9 pages: POST /relay9/api/guest -> { key, amount }. Each key opens one private note of 1000 LTH that was
// deposited beforehand, and is given to one visitor only. The server makes these keys and knows them, so the page moves the money to a key made in the
// visitor's browser at once: that is a payment, and the relayer fronts it from its vault in that pool, hence the large V9_VAULT there.
//   node guests.mjs [COUNT]    DEPLOYER_KEY; makes notes until there are COUNT (1000) in all; can be stopped and run again
// All keys come from one random seed in GUEST_FILE (never published, saved before the first deposit). Whoever holds it can spend what was not given away.
import { chownSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { COIN, DEPLOYED, deployer, die, env, ethers, hostOf, load, log, lth, prover, provider, reason, rpc, save } from './lib.mjs';
import { HybridPools, LANE, keyToString, laneOf } from './vendor/pq/sdk/src/wallet.js';
const AMOUNT = 1000, keyOf = (seed, i) => ethers.getBytes(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['string', 'bytes32', 'uint256'], ['latheon.v9.guest', seed, i])));

/** Gives the keys out. Limits per address and day, and in all per day; addresses are kept in memory only. */
export function createGuests({ file, perIpDay = 3, dailyCap = 200, log: say = () => {}, clock = Date.now }) {
  const stateFile = path.join(path.dirname(file), 'guest-state.json'), byIp = new Map(), day = (l) => l.filter((t) => clock() - t < 86400e3), refuse = (status, error) => ({ status, body: { error } }); let state = null;
  const read = () => { try { return load(file); } catch (e) { say('the file of test wallets is unreadable: ' + e.message); return null; } };   // it grows while deposits are made
  const given = () => { state ??= load(stateFile, { next: 0, times: [] }); if (!Number.isInteger(state.next) || state.next < 0) { state = null; throw new Error('the state of the test wallets is damaged'); } return state; };   // unreadable: stop, a key must never go out twice
  return {
    take(ip) {
      const g = read(); if (!g?.count) return refuse(503, 'Test wallets are not ready yet.'); const s = given(), times = day(s.times), mine = day(byIp.get(ip) ?? []); if (byIp.size > 20000) for (const [k, l] of byIp) if (!day(l).length) byIp.delete(k);
      if (mine.length >= perIpDay) return refuse(429, 'You have already taken test wallets today. Come back tomorrow.'); if (times.length >= dailyCap) return refuse(429, 'All test wallets for today are taken. Come back tomorrow.'); if (s.next >= g.count) return refuse(503, 'All test wallets are taken.');
      const next = { next: s.next + 1, times: [...times, clock()] }; save(stateFile, next); state = next; byIp.set(ip, [...mine, clock()]); say(`test wallet ${next.next} of ${g.count}`);   // first written down, then given away
      return { status: 200, body: { key: keyToString(prover, BigInt(g.chainId), keyOf(g.seed, next.next - 1)), amount: g.amount } };
    },
    status() { const g = read(); if (!g?.count) return { enabled: false }; const s = given(); return { enabled: s.next < g.count, amount: g.amount, left: g.count - s.next, last24h: day(s.times).length, dailyCap, perIpDay }; },
  };
}

async function make() {
  const count = Number(process.argv[2] ?? 1000), file = env('GUEST_FILE', ''), d = load(DEPLOYED) ?? die('V9 is not installed'); if (!Number.isInteger(count) || count < 1 || count > 20000) die('COUNT: 1 to 20000'); if (!file) die('GUEST_FILE is empty');
  const host = hostOf(), chainId = BigInt(d.network.chainId), pools = await HybridPools.connect({ rpc, prover, host, contract: d.pay, addresses: d.pools.map((p) => p.address), router: d.router, fromBlock: d.deployBlock }), pool = pools.list.find((p) => p.coins === AMOUNT);
  const g = load(file) ?? { chainId: String(chainId), pool: pool.address, amount: AMOUNT, seed: ethers.hexlify(ethers.randomBytes(32)), count: 0 }, keep = () => { save(file, g); try { chownSync(file, 1000, 1000); } catch { /* not root: a rehearsal */ } }; if (g.pool !== pool.address) die('the file of test wallets belongs to another pool; it is not changed'); keep();
  const note = (i) => laneOf(prover, host, chainId, keyOf(g.seed, i), LANE.WALLET, 0).note(0), w = deployer(); await pools.sync(); const there = new Set(pool.deposits.map((x) => String(x.classic)));
  const todo = []; for (let i = g.count; i < count; i++) { const n = note(i); if (!there.has(String(n.classic))) todo.push({ i, n }); } const need = BigInt(todo.length * AMOUNT + 50) * COIN, have = await provider.getBalance(w.address); log(`${g.count} test wallets ready, ${todo.length} deposits to make`); if (have < need) die(`the deployer has ${lth(have)} LTH, this needs ${lth(need)}`);
  const deposit = new ethers.Interface(['function deposit(uint256 classic, uint32[9] pq) payable']); let nonce = await provider.getTransactionCount(w.address), gas = 0n; const t = Date.now();
  for (let k = 0; k < todo.length; k += 20) {
    const part = todo.slice(k, k + 20), q = part.map(({ n }) => ({ to: pool.address, value: BigInt(AMOUNT) * COIN, data: deposit.encodeFunctionData('deposit', [n.classic, Array.from(n.pqCommitment)]) }));
    const limit = (await provider.estimateGas({ ...q[0], from: w.address })) * 2n, sent = []; for (const x of q) sent.push(await w.sendTransaction({ ...x, nonce: nonce++, gasLimit: limit }));
    for (const s of sent) { const r = await s.wait(); if (r.status !== 1) die('a deposit failed: ' + s.hash); gas += r.fee; } g.count = part.at(-1).i + 1; keep(); if ((k / 20) % 10 === 9) log(`${g.count} of ${count}`);
  }
  g.count = Math.max(g.count, count); keep(); log(`${g.count} test wallets of ${AMOUNT} LTH, ${Math.round((Date.now() - t) / 1000)} s, ${lth(gas)} LTH of gas`);
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await make().then(() => process.exit(0)).catch((e) => die(reason(e)));
