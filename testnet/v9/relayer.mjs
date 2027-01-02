// The relayer of V9 as a service of its own (vendor/pq/relayer/pay.mjs does the work): own key, own money, own address https://EXPLORER_HOST/relay9/api.
// The relayer of V8 and V8.1 is not touched. It takes payments, withdrawals and moves of old notes, pays at once from its vault in each pool and gets the
// money back 18 hours later. Every minute it finishes, defends and settles; while it is down nobody can rob the pools, but a challenge that stays
// unanswered for 18 hours costs its stake.
// settledSecondsAgo in /status says when it last looked; monitor/server-check.sh raises the alarm after half an hour.
//   node relayer.mjs init            creates RELAYER_KEY_FILE, once
//   node relayer.mjs plan            what setup would do and how much LTH that takes; sends nothing
//   node relayer.mjs fund [AMOUNT]   DEPLOYER_KEY; without AMOUNT what plan says
//   node relayer.mjs setup           registers in every pool and fills stake and vault up to the plan; can be run again
//   node relayer.mjs status          money in every pool, what is still locked
//   node relayer.mjs unfund          takes all that is free out of vaults and stakes, back to the relayer's address
//   node relayer.mjs serve
// Env: V9_VAULT (notes of each size it can pay at once, largest first), V9_STAKE (LTH in every pool; each claim not settled yet locks 2), V9_GAS (LTH for gas),
// PORT, RELAY9_URL (its public address), RELAY9_PER_IP_HOUR, RELAY9_DAILY_CAP, RELAY9_GUEST_PER_IP_DAY, RELAY9_GUEST_DAILY_CAP (test wallets, guests.mjs).
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { COIN, DEPLOYED, HERE, call, deployer, die, env, ethers, load, log, lth, prover, provider, reason, rpc, send, signerOf, view, walletOf } from './lib.mjs';
import { createGuests } from './guests.mjs';
import { createPayRelayer, fileStore, handler } from './vendor/pq/relayer/pay.mjs';
const KEY_FILE = env('RELAYER_KEY_FILE', path.join(HERE, 'secret', 'relayer.key')), DATA = env('RELAYER_DATA', path.join(path.dirname(KEY_FILE), 'relayer-data')), [cmd, arg] = process.argv.slice(2), BASE = '/relay9/api';
const list = (name, d) => env(name, d).split(/[\s,]+/).map(Number), VAULT = list('V9_VAULT', '2 5 6 250 20 60 60 100 100 300'), STAKE = BigInt(env('V9_STAKE', '1000')) * COIN, GAS = BigInt(env('V9_GAS', '200')) * COIN, URL_ = env('RELAY9_URL', 'https://explorer.testnet.latheon.xyz' + BASE);
const deployed = () => load(DEPLOYED) ?? die('V9 is not installed: ./v9-cmd.sh deploy');

if (cmd === 'init') {
  if (!existsSync(KEY_FILE)) { mkdirSync(path.dirname(KEY_FILE), { recursive: true, mode: 0o700 }); writeFileSync(KEY_FILE, ethers.Wallet.createRandom().privateKey + '\n', { mode: 0o600, flag: 'wx' }); console.log('created ' + KEY_FILE + ' (keep it private)'); }
  console.log("V9's relayer: " + walletOf(readFileSync(KEY_FILE, 'utf8')).address); process.exit(0);
}
if (!existsSync(KEY_FILE) && cmd !== 'serve') die('no key yet: ./v9-cmd.sh relayer-init');
const wallet = existsSync(KEY_FILE) ? walletOf(readFileSync(KEY_FILE, 'utf8')) : null;

/** What every pool has of this relayer, and what it lacks of the plan. */
async function state() {
  const d = deployed(); if (VAULT.length !== d.pools.length || VAULT.some((n) => !Number.isInteger(n) || n < 0)) die(`V9_VAULT needs ${d.pools.length} whole numbers`);
  const pools = await Promise.all(d.pools.map(async (p, i) => {
    const index = await view(p.address, 'relayerIndex(address) view returns (uint256)', wallet.address), r = index ? await view(p.address, 'relayer(uint256) view returns (address,uint256,uint256,uint256,uint256)', index) : [null, 0n, 0n, 0n, 0n], operator = index ? await view(p.address, 'isOperator(uint256,address) view returns (bool)', index, d.pay) : false;
    const target = BigInt(VAULT[i] * p.coins) * COIN, out = (r[2] / (2n * COIN)) * BigInt(p.coins) * COIN;   // money that is on its way back counts, or every run would add more
    return { ...p, index, stake: r[1], locked: r[2], vault: r[3], out, operator, addStake: r[1] < STAKE ? STAKE - r[1] : 0n, addVault: r[3] + out < target ? target - r[3] - out : 0n };
  }));
  const needs = pools.reduce((s, p) => s + p.addStake + p.addVault, 0n), balance = await provider.getBalance(wallet.address); return { d, pools, needs, balance, lacks: needs + GAS > balance ? needs + GAS - balance : 0n };
}
const table = (s) => { for (const p of s.pools) console.log(`${String(p.coins).padStart(6)}: vault ${lth(p.vault)}, on its way back ${lth(p.out)}, stake ${lth(p.stake)}, locked ${lth(p.locked)}${p.index ? '' : ', not registered'}${p.index && !p.operator ? ', the payment contract is not allowed yet' : ''}`); console.log(`address ${wallet.address}: ${lth(s.balance)} LTH`); };

const commands = {
  async plan() { const s = await state(); table(s); console.log(`setup would put ${lth(s.needs)} LTH into the pools and keep ${lth(GAS)} for gas; still to send to the relayer: ${lth(s.lacks)} LTH`); },
  async status() { table(await state()); },
  async fund() {
    if (arg && !/^\d+(\.\d+)?$/.test(arg)) die('usage: fund [AMOUNT]'); const amount = arg ? ethers.parseEther(arg) : (await state()).lacks; if (!amount) return console.log('the relayer has enough'); const w = deployer(), b = await provider.getBalance(w.address);
    if (b < amount + 10n * COIN) die(`the deployer has ${lth(b)} LTH, this needs ${lth(amount + 10n * COIN)}`); const r = await send(w, 'fund', { to: wallet.address, value: amount }); console.log(`sent ${lth(amount)} LTH, ${r.hash}; the relayer has ${lth(await provider.getBalance(wallet.address))} LTH`);
  },
  async setup() {
    const s = await state(); if (s.needs + (s.needs ? GAS / 2n : COIN) > s.balance) die(`the relayer lacks ${lth(s.lacks)} LTH: ./v9-cmd.sh relayer-fund`);
    for (const p of s.pools) {
      if (!p.index) await send(wallet, 'registration', { to: p.address, data: call('registerRelayer(string)', URL_) }); if (p.addStake) await send(wallet, 'stake', { to: p.address, data: call('stake() payable'), value: p.addStake }); if (p.addVault) await send(wallet, 'vault', { to: p.address, data: call('fund() payable'), value: p.addVault }); if (!p.operator) await send(wallet, 'operator', { to: p.address, data: call('setOperator(address,bool)', s.d.pay, true) });
      log(`pool ${p.coins}: ready`);
    }
    table(await state());
  },
  async unfund() { const s = await state(); for (const p of s.pools) { if (p.vault) await send(wallet, 'vault', { to: p.address, data: call('unfund(uint256)', p.vault) }); if (p.stake > p.locked) await send(wallet, 'stake', { to: p.address, data: call('unstake(uint256)', p.stake - p.locked) }); } table(await state()); },
  async serve() {
    let relayer = null, why = 'starting', low = false, settled = 0; const limits = { perIpHour: Number(env('RELAY9_PER_IP_HOUR', '120')), dailyCap: Number(env('RELAY9_DAILY_CAP', '2000')) };
    const guests = createGuests({ file: env('GUEST_FILE', path.join(path.dirname(KEY_FILE), 'guests.json')), perIpDay: Number(env('RELAY9_GUEST_PER_IP_DAY', '3')), dailyCap: Number(env('RELAY9_GUEST_DAILY_CAP', '200')), log });
    async function begin() {
      if (!wallet) throw new Error('no key yet: ./v9-cmd.sh relayer-init, then restart the service'); const d = load(DEPLOYED); if (!d) throw new Error('V9 is not installed yet');
      return createPayRelayer({ rpc, prover, contract: d.pay, pools: d.pools.map((p) => p.address), signer: signerOf(wallet), store: fileStore(DATA), fromBlock: d.deployBlock, mover: d.mover, log, ...limits });
    }
    const turn = async () => {
      try { if (!relayer) { relayer = await begin(); log(`ready: ${wallet.address}`); } low = (await provider.getBalance(wallet.address)) < COIN; if (low) log('less than 1 LTH for gas: payments are refused'); const done = await relayer.tick(); settled = Date.now(); why = ''; if (done.length) log('done: ' + done.join(', ')); }
      catch (e) { const m = reason(e); if (m !== why) log((relayer ? 'not this time: ' : 'waiting: ') + m); why = m; }
      setTimeout(turn, relayer ? 60_000 : 15_000);
    };
    const ipOf = (q) => String(q.headers['x-forwarded-for'] ?? '').split(',').pop().trim() || q.socket.remoteAddress;   // the last one is written by our Caddy, those before it by anyone
    const answer = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    createServer(async (q, a) => {
      if (!q.url.startsWith(BASE + '/')) return answer(a, 404, { error: 'Not found.' }); q.url = q.url.slice(BASE.length); const path_ = q.url.split('?')[0];
      if (q.method === 'GET' && path_ === '/status') { try { return answer(a, 200, relayer ? { enabled: !low, settledSecondsAgo: Math.round((Date.now() - settled) / 1000), guest: guests.status(), ...(await relayer.status()), balance: lth(await provider.getBalance(wallet.address)) } : { enabled: false }); } catch (e) { log('status: ' + reason(e)); return answer(a, 503, { error: 'The relayer has trouble with its node. Try again.' }); } }
      if (q.method !== 'OPTIONS' && (!relayer || (low && ['/pay', '/withdraw', '/move', '/guest'].includes(path_)))) { q.resume(); return answer(a, 503, { error: 'The relayer is not ready. Try again later.' }); }
      if (q.method === 'POST' && path_ === '/guest') { q.resume(); try { const r = guests.take(ipOf(q)); return answer(a, r.status, r.body); } catch (e) { log('test wallets: ' + e.message); return answer(a, 503, { error: 'Test wallets are not ready yet.' }); } }
      return handler(relayer, { ipOf, log })(q, a);
    }).listen(Number(env('PORT', '8091')), () => log('listening')); turn();
  },
};
if (!commands[cmd]) die('usage: node relayer.mjs init | plan | fund [AMOUNT] | setup | status | unfund | serve');
await commands[cmd]().then(() => cmd === 'serve' || process.exit(0)).catch((e) => die(reason(e)));
