'use strict';
/**
 * Quest checks for the Latheon test chain (Zealy and Galxe), testnet only.
 *
 *   GET  /quests                          page: get your code, upload a disclosure report
 *   GET  /quests/api/status               public settings
 *   GET  /quests/api/code?address=0x…     the one-time auditor code for this address (deterministic, HMAC of a secret)
 *   POST /quests/api/report               {address, report}: checks a disclosure report made for that code
 *   GET  /quests/api/check/TASK?address=  Galxe REST credential: always 200, {"ok": 1|0, "reason": "…"}
 *   POST /quests/api/zealy/TASK           Zealy API task: X-Api-Key, body.accounts.wallet; 200 or 400 {"message"}
 *
 * TASK is one of:
 *   faucet     the address received LTH from our faucet
 *   deposit    the address sent a successful transaction to a current (V8 or V7) pool or router
 *   deposit-v8 the same, V8 pools and router only
 *   report     the address uploaded a valid disclosure report: proof accepted by the chain's verifier for its circuit
 *              (disclose for V7 notes, disclose_v2 for V8 notes), made for this address's code, for a deposit in a
 *              current pool whose transaction was sent from this address
 *   report-v8  the same, with at least one accepted V8 row (reports accepted before 28 November 2026 did not record
 *              the generation: upload again)
 *
 * V8.1 pools and router count as V8: same commitments and the same disclose_v2 proof.
 *
 * Receipts (disclose_link, disclose_link_v2) are refused: a receipt also shows the auditor the note's withdrawal (recipient, relayer,
 * fee), and the quests never look at withdrawals.
 *
 * What it never asks for or checks: withdrawals. Checking a withdrawal would require linking the deposit wallet with
 * the withdrawal address, which is exactly what the pools hide. The report task shows one deposit to us as the
 * "auditor", which is the feature it is meant to demonstrate.
 *
 * Reads only public data: Blockscout's API (inside the compose network) and the chain's RPC. Its only secret is the
 * HMAC key for the codes (QUESTS_SECRET_FILE, created on first start); its only state is the list of addresses with an
 * accepted report (STATE_FILE). Env: L3_RPC, LATHEON_JSON, BLOCKSCOUT_API, FAUCET_STATUS_URL, QUESTS_SECRET_FILE,
 * STATE_DIR, ZEALY_API_KEY (empty: Zealy endpoint off), PORT (8095), MAX_ITEMS (20).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ADDR = /^0x[0-9a-fA-F]{40}$/;
/** Open pools and routers of the V8 and V8.1 entries (either may be null), V8.1 first. */
function v8Family(v8, v81) {
  const open = (x) => !x.frozen && !x.forgeable && String(x.version).startsWith('v8');
  const of = (k) => [v81, v8].flatMap((d) => (d && d[k]) || []).filter(open);
  return { pools: of('pools'), routers: of('routers') };
}

const TASKS = ['faucet', 'deposit', 'deposit-v8', 'report', 'report-v8'];
const VERIFIER_ABI = ['function verifyProof(uint[2] _pA, uint[2][2] _pB, uint[2] _pC, uint[3] _pubSignals) view returns (bool)'];

class Refusal extends Error { constructor(message) { super(message); this.refusal = true; } }

/**
 * Core logic with injected I/O so it can be tested without a chain.
 * @param {object} o
 * @param {Buffer} o.secret                 HMAC key for the codes
 * @param {string[]} o.currentPools         V7 pool addresses
 * @param {string[]} [o.v8Pools]            V8 pool addresses (also current; their rows carry circuit disclose_v2 or disclose_link)
 * @param {(pool:string) => bigint} [o.ctxOf]  V8 pool context, keccak256(abi.encode("latheon.v8.ctx", chainId, pool)) mod p
 * @param {string[]} o.currentTargets       V7 and V8 pools and routers (deposit targets)
 * @param {string[]} [o.v8Targets]          V8 pools and routers only (task deposit-v8)
 * @param {string} o.discloseVerifier
 * @param {(addr:string, filter:'to'|'from') => Promise<object[]>} o.addressTxs   Blockscout transactions of an address
 * @param {() => Promise<string>} o.faucetAddress
 * @param {(pool:string, commitment:bigint) => Promise<{txHash:string}|null>} o.findDeposit
 * @param {(txHash:string) => Promise<string>} o.txFrom
 * @param {(pA, pB, pC, pub, kind) => Promise<boolean>} o.verifyOnChain   kind: 'disclose', 'disclose_v2' or 'disclose_link'
 * @param {{reports: object}} o.state
 * @param {() => void} o.save
 */
function createQuests(o) {
  const pools = new Set(o.currentPools.map((a) => a.toLowerCase()));
  const pools8 = new Set((o.v8Pools || []).map((a) => a.toLowerCase()));
  const targets = new Set(o.currentTargets.map((a) => a.toLowerCase()));
  const targets8 = new Set((o.v8Targets || []).map((a) => a.toLowerCase()));
  const maxItems = o.maxItems || 20;
  const lower = (a) => {
    if (typeof a !== 'string' || !ADDR.test(a.trim())) throw new Refusal('Not a valid 0x address.');
    return a.trim().toLowerCase();
  };
  const codeFor = (addr) => BigInt('0x' + crypto.createHmac('sha256', o.secret).update('latheon-quest-code:' + lower(addr)).digest('hex').slice(0, 16)).toString();
  const ok = (tx) => tx && (tx.status === 'ok' || tx.result === 'success');

  async function faucet(addr) {
    const a = lower(addr), f = (await o.faucetAddress()).toLowerCase();
    const txs = await o.addressTxs(a, 'to');
    return txs.some((t) => ok(t) && t.from && String(t.from.hash).toLowerCase() === f)
      ? { ok: 1, reason: 'Received LTH from the Latheon faucet.' }
      : { ok: 0, reason: 'No faucet transfer to this address found yet. Claim at explorer.testnet.latheon.xyz/faucet (it can take a few seconds to show).' };
  }

  async function deposit(addr, v8only) {
    const a = lower(addr), set = v8only ? targets8 : targets;
    const txs = await o.addressTxs(a, 'from');
    return txs.some((t) => ok(t) && t.to && set.has(String(t.to.hash).toLowerCase()) && BigInt(t.value || '0') > 0n)
      ? { ok: 1, reason: v8only ? 'Deposit into a V8 Latheon pool found.' : 'Deposit into a current Latheon pool found.' }
      : { ok: 0, reason: v8only ? 'No deposit into a V8 Latheon pool or router from this address yet. Use latheon.xyz/demo (V8.1 is the default).' : 'No deposit into a current (V8 or V7) Latheon pool from this address yet. Use latheon.xyz/demo.' };
  }

  async function report(addr, v8only) {
    const a = lower(addr), r = o.state.reports[a];
    if (r && (!v8only || r.v8 > 0)) return { ok: 1, reason: v8only ? 'Disclosure report with a V8 deposit accepted.' : 'Disclosure report accepted.' };
    return { ok: 0, reason: (v8only && r ? 'Your accepted report has no V8 deposit (or was accepted before 28 November 2026). ' : 'No accepted disclosure report for this address yet. ') + 'Upload a report for a V8 deposit at explorer.testnet.latheon.xyz/quests.'.replace(v8only ? '' : 'for a V8 deposit ', '') };
  }

  async function check(task, addr) {
    if (task === 'faucet') return faucet(addr);
    if (task === 'deposit') return deposit(addr, false);
    if (task === 'deposit-v8') return deposit(addr, true);
    if (task === 'report') return report(addr, false);
    if (task === 'report-v8') return report(addr, true);
    throw new Refusal('Unknown task.');
  }

  /** Checks an uploaded report (spec docs/disclosure-report-format.md, section 5, steps 1-4 and 7, plus the sender). */
  async function submitReport(addr, rep) {
    const a = lower(addr), code = codeFor(a);
    if (!rep || rep.type !== 'latheon-disclosure-report' || (rep.version !== 1 && rep.version !== 2)) throw new Refusal('This is not a Latheon disclosure report file (version 1 or 2).');
    if (!Array.isArray(rep.items) || !rep.items.length) throw new Refusal('The report has no rows.');
    if (String(rep.auditorNonce) !== code) throw new Refusal('The report was made for a different code. Get your code on this page for this address, make the report again with it.');
    if (rep.items.length > maxItems) throw new Refusal(`Too many rows: one is enough, at most ${maxItems}.`);
    const accepted = [], problems = []; let v8rows = 0;
    for (let i = 0; i < rep.items.length; i++) {
      const x = rep.items[i] || {}, p = x.proof || {};
      const row = `Row ${i + 1}: `;
      try {
        if (x.keys !== undefined) { problems.push(row + 'contains keys; never send keys of a note to anyone. Make the report without them.'); continue; }
        // circuit of the row: V7 rows have none (disclose); V8 rows name disclose_v2 or disclose_link (a receipt)
        const kind = x.circuit === undefined ? 'disclose' : String(x.circuit);
        const nSig = { disclose: 3, disclose_v2: 3, disclose_link: 5, disclose_link_v2: 5 }[kind];
        if (!nSig) { problems.push(row + 'unknown proof type.'); continue; }
        if (kind === 'disclose_link' || kind === 'disclose_link_v2') { problems.push(row + 'is a receipt: it would also show us your withdrawal, and the quests never look at withdrawals. Make the report again without the receipt option.'); continue; }
        if (!(Array.isArray(p.pA) && p.pA.length === 2 && Array.isArray(p.pB) && p.pB.length === 2 && Array.isArray(p.pC) && p.pC.length === 2 && Array.isArray(p.pubSignals) && p.pubSignals.length === nSig)) { problems.push(row + 'malformed proof.'); continue; }
        const pub = p.pubSignals.map((v) => BigInt(v));
        if (pub[kind === 'disclose_link' ? 3 : 2].toString() !== code) { problems.push(row + 'proof made for a different code.'); continue; }
        if (pub[0].toString() !== String(BigInt(x.commitment))) { problems.push(row + 'commitment does not match the proof.'); continue; }
        const pool = typeof x.pool === 'string' ? x.pool.toLowerCase() : '';
        if (kind === 'disclose' ? !pools.has(pool) : !pools8.has(pool)) { problems.push(row + (pools.has(pool) || pools8.has(pool) ? 'proof type does not match the pool generation.' : 'not a current (V8 or V7) Latheon pool.')); continue; }
        if (kind === 'disclose_link' && (!o.ctxOf || pub[2] !== o.ctxOf(x.pool))) { problems.push(row + 'the receipt names another pool.'); continue; }
        if (!(await o.verifyOnChain(p.pA, p.pB, p.pC, p.pubSignals, kind))) { problems.push(row + 'the verifier rejected the proof.'); continue; }
        const dep = await o.findDeposit(x.pool, pub[0]);
        if (!dep) { problems.push(row + 'no such deposit in that pool.'); continue; }
        if ((await o.txFrom(dep.txHash)).toLowerCase() !== a) { problems.push(row + 'that deposit was not sent from this address.'); continue; }
        accepted.push(pub[0].toString()); if (kind !== 'disclose') v8rows++;
      } catch (e) { problems.push(row + 'could not be checked (' + (e.shortMessage || e.message) + ').'); }
    }
    if (!accepted.length) throw new Refusal('Report not accepted. ' + problems.join(' '));
    const prev = o.state.reports[a];
    o.state.reports[a] = { at: new Date().toISOString(), rows: accepted.length, v8: v8rows + (prev && prev.v8 ? prev.v8 : 0) };
    o.save();
    return { ok: 1, accepted: accepted.length, v8: v8rows, problems, reason: 'Disclosure report accepted' + (v8rows ? ' (with a V8 deposit).' : '.') };
  }

  return { codeFor, check, submitReport, TASKS };
}

// ---------------------------------------------------------------------------------------------------------------------

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Refusal('Request too large.')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(new Refusal('Body is not JSON.')); } });
    req.on('error', reject);
  });
}

function main() {
  const { ethers } = require('ethers');
  const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
  const log = (m) => console.log(new Date().toISOString() + ' ' + m);
  const L3_RPC = env('L3_RPC', 'http://nitro:8449');
  const BLOCKSCOUT_API = env('BLOCKSCOUT_API', 'http://blockscout:4000/api/v2').replace(/\/$/, '');
  const FAUCET_STATUS_URL = env('FAUCET_STATUS_URL', 'http://faucet:8080/faucet/api/status');
  const STATE_DIR = env('STATE_DIR', '/quests/secret');
  const SECRET_FILE = env('QUESTS_SECRET_FILE', path.join(STATE_DIR, 'quests.key'));
  const STATE_FILE = path.join(STATE_DIR, 'reports.json');
  const ZEALY_API_KEY = env('ZEALY_API_KEY', '');
  const PAGE = fs.readFileSync(path.join(__dirname, 'page.html'), 'utf8');

  let secret;
  try { secret = Buffer.from(fs.readFileSync(SECRET_FILE, 'utf8').trim(), 'hex'); } catch (e) {
    secret = crypto.randomBytes(32); fs.writeFileSync(SECRET_FILE, secret.toString('hex') + '\n', { mode: 0o600 }); log('created a new code secret');
  }
  let state = { reports: {} };
  try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch (e) { /* first start */ }
  const save = () => { const tmp = STATE_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(state)); fs.renameSync(tmp, STATE_FILE); };

  const dep = JSON.parse(fs.readFileSync(env('LATHEON_JSON', '/latheon-out/latheon-deployments.json'), 'utf8'));
  const cur = (x) => (x.version === 'v7-native' || x.version === 'v7') && !x.frozen && !x.forgeable;
  const curPools = dep.pools.filter(cur);
  const curRouters = (dep.routers || []).filter(cur);
  // V8 and V8.1 (deploy-v8 and deploy-v81 write their own files next to the V7 one)
  const read8 = (path8, name) => { try { return JSON.parse(fs.readFileSync(path8, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') log(`${name} entry unreadable, ${name} not checked: ` + e.message); return null; } };
  const outDir = path.dirname(env('LATHEON_JSON', '/latheon-out/latheon-deployments.json'));
  const v8 = read8(env('LATHEON_JSON_V8', path.join(outDir, 'latheon-deployments-v8.json')), 'V8');
  const v81 = read8(env('LATHEON_JSON_V81', path.join(outDir, 'latheon-deployments-v81.json')), 'V8.1');
  const { pools: v8Pools, routers: v8Routers } = v8Family(v8, v81);
  const provider = new ethers.JsonRpcProvider(L3_RPC, undefined, { staticNetwork: true });
  const LINK_ABI = ['function verifyProof(uint[2] _pA, uint[2][2] _pB, uint[2] _pC, uint[5] _pubSignals) view returns (bool)'];
  const verifiers = { disclose: new ethers.Contract(dep.network.discloseVerifier, VERIFIER_ABI, provider) };
  // V8.1 pools use the same disclose_v2 verifier contract as V8
  if (v8 || v81) verifiers.disclose_v2 = new ethers.Contract((v8 || v81).verifiers.disclose, VERIFIER_ABI, provider);
  if (v8) { verifiers.disclose_link = new ethers.Contract(v8.verifiers.discloseLink, LINK_ABI, provider); }
  const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n, chainId = BigInt((v8 && v8.network.chainId) || (v81 && v81.network && v81.network.chainId) || dep.network.chainId || 0);
  const ctxOf = (pool) => BigInt(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['string', 'uint256', 'address'], ['latheon.v8.ctx', chainId, ethers.getAddress(pool)]))) % FIELD;
  const depositTopic = ethers.id('Deposit(uint256,uint32,uint256)');
  const startOf = new Map(curPools.concat(v8Pools).map((p) => [p.address.toLowerCase(), Number(p.deployBlock || 0)]));

  let faucetAddr = null;
  async function getJson(url) {
    const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' from ' + url.split('?')[0]);
    return r.json();
  }
  const q = createQuests({
    secret, state, save,
    currentPools: curPools.map((p) => p.address),
    currentTargets: curPools.concat(v8Pools).map((p) => p.address).concat(curRouters.concat(v8Routers).map((r) => r.address)),
    v8Pools: v8Pools.map((p) => p.address), ctxOf,
    v8Targets: v8Pools.map((p) => p.address).concat(v8Routers.map((r) => r.address)),
    discloseVerifier: dep.network.discloseVerifier,
    faucetAddress: async () => faucetAddr || (faucetAddr = (await getJson(FAUCET_STATUS_URL)).address),
    addressTxs: async (a, filter) => {
      let url = `${BLOCKSCOUT_API}/addresses/${a}/transactions?filter=${filter}`, all = [];
      for (let page = 0; page < 4 && url; page++) {
        const j = await getJson(url); all = all.concat(j.items || []);
        url = j.next_page_params ? `${BLOCKSCOUT_API}/addresses/${a}/transactions?filter=${filter}&` + new URLSearchParams(j.next_page_params).toString() : null;
      }
      return all;
    },
    findDeposit: async (pool, commitment) => {
      const logs = await provider.getLogs({ address: pool, topics: [depositTopic, ethers.toBeHex(commitment, 32)], fromBlock: startOf.get(pool.toLowerCase()) || 0, toBlock: 'latest' });
      return logs.length ? { txHash: logs[0].transactionHash } : null;
    },
    txFrom: async (h) => (await provider.getTransaction(h)).from,
    verifyOnChain: async (pA, pB, pC, pub, kind) => { const v = verifiers[kind || 'disclose']; if (!v) return false; try { return await v.verifyProof(pA, pB, pC, pub); } catch (e) { if (e.code === 'CALL_EXCEPTION') return false; throw e; } },
  });

  const send = (res, code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname.replace(/\/+$/, '') || '/';
    try {
      if (req.method === 'GET' && (p === '/quests' || p === '/')) return send(res, 200, PAGE, 'text/html');
      if (req.method === 'GET' && p === '/quests/api/status') return send(res, 200, { tasks: TASKS, pools: curPools.map((x) => ({ address: x.address, amount: x.amount })), routers: curRouters.map((x) => x.address), v8Pools: v8Pools.map((x) => ({ address: x.address, amount: x.amount })), v8Routers: v8Routers.map((x) => x.address), zealy: !!ZEALY_API_KEY, acceptedReports: Object.keys(state.reports).length });
      if (req.method === 'GET' && p === '/quests/api/code') return send(res, 200, { address: (u.searchParams.get('address') || '').toLowerCase(), code: q.codeFor(u.searchParams.get('address')) });
      if (req.method === 'POST' && p === '/quests/api/report') {
        const b = await readBody(req, 256 * 1024);
        const r = await q.submitReport(b.address, b.report);
        log('report accepted for ' + String(b.address).toLowerCase() + ' rows ' + r.accepted);
        return send(res, 200, r);
      }
      let m = p.match(/^\/quests\/api\/check\/([a-z0-9-]+)$/);
      if (req.method === 'GET' && m) {
        try { return send(res, 200, await q.check(m[1], u.searchParams.get('address'))); } catch (e) { return send(res, 200, { ok: 0, reason: e.refusal ? e.message : 'Check failed, try again in a minute.' }); }
      }
      m = p.match(/^\/quests\/api\/zealy\/([a-z0-9-]+)$/);
      if (req.method === 'POST' && m) {
        if (!ZEALY_API_KEY) return send(res, 400, { message: 'Zealy checks are not configured.' });
        const given = String(req.headers['x-api-key'] || '');
        if (given.length !== ZEALY_API_KEY.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(ZEALY_API_KEY))) return send(res, 400, { message: 'Invalid API key.' });
        const b = await readBody(req, 16 * 1024);
        const wallet = b && b.accounts && b.accounts.wallet;
        if (!wallet) return send(res, 400, { message: 'Connect an EVM wallet in Zealy first.' });
        const short = typeof wallet === 'string' && wallet.length > 12 ? wallet.slice(0, 6) + '…' + wallet.slice(-4) : String(wallet);
        let r; try { r = await q.check(m[1], wallet); } catch (e) {
          log(`zealy ${m[1]} ${String(wallet).toLowerCase()} error ${e.refusal ? e.message : (e.message || e)}`);
          return send(res, 400, { message: (e.refusal ? e.message : 'Check failed, try again in a minute.') + ` (wallet ${short})` });
        }
        log(`zealy ${m[1]} ${String(wallet).toLowerCase()} ${r.ok ? 'ok' : 'no'}`);
        return r.ok ? send(res, 200, { message: r.reason }) : send(res, 400, { message: r.reason + ` Checked wallet: ${short}.` });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (e) {
      if (e.refusal) return send(res, 400, { error: e.message });
      log('error ' + req.method + ' ' + p + ': ' + (e.stack || e.message));
      return send(res, 500, { error: 'Internal error, try again later.' });
    }
  });
  const port = Number(env('PORT', '8095'));
  server.listen(port, () => log(`quests listening on ${port}; pools ${curPools.length}, routers ${curRouters.length}, V8 pools ${v8Pools.length}, V8 routers ${v8Routers.length}, zealy ${ZEALY_API_KEY ? 'on' : 'off'}, accepted reports ${Object.keys(state.reports).length}`));
}

module.exports = { createQuests, v8Family, Refusal, TASKS };
if (require.main === module) main();
