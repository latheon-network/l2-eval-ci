'use strict';
/*
 * Test wallets for visitors: POST /relay/api/guest -> { key, amount }. Each key opens one private note made beforehand by
 * ./latheon-cmd.sh guest-deposits, and is given to one visitor only.
 *
 * Honest limits: whoever runs this server knows the key, as it made it. The page therefore makes a key of its own in the
 * browser and puts the change of the first payment under it. Limits: RELAY_GUEST_PER_IP_DAY wallets per address and day,
 * RELAY_GUEST_DAILY_CAP in all. IP addresses are kept in memory only, for the limit.
 */
const fs = require('fs'), path = require('path');
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;

function createGuests({ ethers, file, stateFile = path.join(path.dirname(file), 'guest-state.json'), perIpDay = 3, dailyCap = 200, exempt = new Set(), log = () => {}, clock = Date.now }) {
  const byIp = new Map(); let state = null;
  // The file grows while deposits are made; it is read again for every request.
  const read = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') log('guest file unreadable: ' + e.message); return null; } };
  /** How many keys were given away. A file that cannot be read stops the service: a key must never go out twice. */
  const load = () => { if (state) return state; try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; state = { next: 0, times: [] }; } if (!Number.isInteger(state.next) || state.next < 0) { state = null; throw new Error('guest state is damaged'); } return state; };
  const save = (s) => { const t = stateFile + '.tmp', fd = fs.openSync(t, 'w', 0o600); try { fs.writeSync(fd, JSON.stringify(s)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } fs.renameSync(t, stateFile); state = s; };
  const day = (l) => l.filter((t) => clock() - t < 86400e3);
  const refuse = (status, error) => ({ status, body: { error } });
  function take(ip) {
    const g = read(); if (!g) return refuse(503, 'Test wallets are not ready yet.');
    const s = load(), times = day(s.times), mine = day(byIp.get(ip) || []); if (byIp.size > 20000) for (const [k, l] of byIp) if (!day(l).length) byIp.delete(k);
    if (!exempt.has(ip) && mine.length >= perIpDay) return refuse(429, 'You have already taken test wallets today. Come back tomorrow.');
    if (times.length >= dailyCap) return refuse(429, 'All test wallets for today are taken. Come back tomorrow.');
    if (s.next >= g.count) return refuse(503, 'All test wallets are taken.');
    save({ next: s.next + 1, times: [...times, clock()] });   // first written down, then given away
    byIp.set(ip, [...mine, clock()]); log(`guest wallet ${s.next + 1} of ${g.count}`);
    const master = BigInt(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['string', 'bytes32', 'uint256'], ['latheon.guest', g.seed, s.next]))) % FIELD;
    return { status: 200, body: { key: `latheon-master:${g.chainId}:${g.router}:${master}`, amount: g.amount } };
  }
  function status() { const g = read(); if (!g) return { enabled: false }; const s = load(), last24h = day(s.times).length; return { enabled: s.next < g.count, amount: g.amount, left: g.count - s.next, last24h, dailyCap, perIpDay }; }
  return { take, status };
}
module.exports = { createGuests };
