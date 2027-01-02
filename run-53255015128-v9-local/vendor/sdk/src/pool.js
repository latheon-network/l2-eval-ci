'use strict';
/*
 * One fixed pool: deposit (V8 and V7), and withdraw with a proof bound to recipient, relayer, fee, payment reference and
 * chain (V8), to recipient, relayer and fee (V7/V6) or to the recipient (V5, withdrawals of existing notes only).
 */
const { Contract, ZeroAddress, getAddress, toBeHex } = require('ethers');
const { POOL_ABI, VERIFIER_ABI, ERC20_ABI, ROOT_HISTORY } = require('./constants');
const { assertDepositable } = require('./deployments');
const { computeNullifierHash, computeCommitment, commitmentFor, nullifierFor, contextOf } = require('./poseidon');
const { generateNote, decodeNote } = require('./notes');
const { getProofInputsForCommitment, fetchSpent } = require('./merkleTree');
const { loadCircuit, buildWithdrawInput, proveWithdraw } = require('./prove');
const { relayWithdraw, hasRelayer } = require('./relayer');

const ROOT_RETRIES = 3;   // proofs name a root the pool may forget (ROOT_HISTORY newer deposits); re-prove that many times

const isSigner = (x) => !!(x && typeof x.sendTransaction === 'function' && typeof x.getAddress === 'function');
const providerOf = (x) => (isSigner(x) ? x.provider : x);
const poolContract = (pool, runner) => new Contract(pool.address, POOL_ABI[pool.version], runner);

/** A deposit's gas depends on which tree slots it writes; send with 30 % over the estimate (only the gas used is paid). */
async function sendWithGasMargin(contract, method, args, overrides = {}) {
  const est = await contract[method].estimateGas(...args, overrides);
  return contract[method](...args, Object.assign({}, overrides, { gasLimit: est * 13n / 10n }));
}
/** Fee caps for a transaction sent after proving: twice the latest base fee plus the tip, so a base fee that rose meanwhile does not get it refused. */
async function feeOverrides(provider) {
  try { const fd = await provider.getFeeData(); return fd.maxFeePerGas ? { maxFeePerGas: fd.maxFeePerGas, maxPriorityFeePerGas: fd.maxPriorityFeePerGas } : {}; }
  catch (e) { return {}; }
}

/**
 * Deposits one note of `pool.denomination` into a V7 pool. Refuses every pre-V7 or flagged pool.
 * Native pools take the coin as msg.value; an ERC-20 pool gets an approve first.
 * @returns {Promise<{note: string, spendKey: bigint, viewKey: bigint, commitment: bigint, leafIndex: number, txHash: string, receipt: object}>}
 */
/**
 * True when `commitment` was already deposited into `pool` (one eth_getLogs query on the Deposit event, whose commitment
 * is indexed). The same note twice in one pool can be withdrawn only once (both leaves have the same nullifier; review
 * finding I-2, fixed in V8.1, whose pools refuse it themselves), so deposits with caller-supplied keys check first.
 */
async function commitmentInPool(provider, pool, commitment) {
  const c = poolContract(pool, providerOf(provider));
  const logs = await providerOf(provider).getLogs({ address: pool.address, topics: [c.interface.getEvent('Deposit').topicHash, toBeHex(BigInt(commitment), 32)], fromBlock: pool.deployBlock || 0, toBlock: 'latest' });
  return logs.length > 0;
}

/** Refuse a deposit whose commitment(s) already sit in their pool. items: [{ pool, commitment }]. */
async function assertNotDeposited(provider, items) {
  const found = await Promise.all(items.map((x) => commitmentInPool(provider, x.pool, x.commitment)));
  const dup = items.filter((_, i) => found[i]);
  if (dup.length) throw new Error(`This note is already in the ${dup.map((x) => x.pool.id || x.pool.address).join(', ')} pool: a second deposit of the same note could never be withdrawn. Use new keys (or a new master key). Pass { allowDuplicate: true } only if you really mean it.`);
}

async function deposit(signer, pool, opts = {}) {
  assertDepositable(pool);
  if (!isSigner(signer)) throw new Error('deposit needs an ethers Signer');
  const n = generateNote(pool, opts);
  // Random keys never repeat; keys the caller supplies might (a retried deposit), so check those first.
  if ((opts.spendKey !== undefined || opts.viewKey !== undefined) && !opts.allowDuplicate) await assertNotDeposited(signer.provider, [{ pool, commitment: n.commitment }]);
  const contract = poolContract(pool, signer);
  const overrides = {};
  if (pool.native) overrides.value = pool.denomination;
  else {
    const token = new Contract(pool.tok.address, ERC20_ABI, signer);
    const owner = await signer.getAddress();
    if ((await token.allowance(owner, pool.address)) < pool.denomination) await (await token.approve(pool.address, pool.denomination)).wait();
  }
  const tx = await sendWithGasMargin(contract, 'deposit', [n.commitment], overrides);
  const receipt = await tx.wait();
  const ev = receipt.logs.map((l) => { try { return contract.interface.parseLog(l); } catch (e) { return null; } }).find((e) => e && e.name === 'Deposit');
  return Object.assign(n, { leafIndex: ev ? Number(ev.args.leafIndex) : null, txHash: receipt.hash, receipt });
}

/**
 * True when the note (by spendKey, by nullifier hash, or a decoded note) is already spent in `pool`.
 * Decided locally from a scan of all the pool's withdrawals (fetchSpent), so the RPC endpoint is never asked about one
 * note. opts: { spent } a fetchSpent() result to reuse; { scanOpts } for the scan; { direct: true } asks the pool's
 * nullifierHashes(x) instead (one cheap call, but it shows the endpoint which note you hold).
 */
async function isSpent(provider, pool, keyOrNote, opts = {}) {
  let nh;
  if (keyOrNote && typeof keyOrNote === 'object') {
    if (keyOrNote.nullifierHash !== undefined) nh = BigInt(keyOrNote.nullifierHash);
    else if (keyOrNote.spendKey !== undefined) nh = nullifierFor(pool, keyOrNote.spendKey, keyOrNote.viewKey);
    else throw new Error('isSpent: pass a note, a spendKey or { nullifierHash }');
  } else if (pool.nullifierV81) throw new Error('isSpent: a V8.1 pool needs the note (spendKey and viewKey), not the spendKey alone');
  else nh = nullifierFor(pool, keyOrNote);
  if (opts.direct) return poolContract(pool, providerOf(provider)).nullifierHashes(nh);
  const spent = opts.spent || await fetchSpent(providerOf(provider), pool, opts.scanOpts);
  return spent.has(nh);
}
/** True when the pool still remembers `root` (one of its last ROOT_HISTORY roots). */
async function isKnownRoot(provider, pool, root) { return poolContract(pool, providerOf(provider)).isKnownRoot(root); }

/** Checks a proof against the pool's verifier contract (a view call; what the pool itself does). */
async function verifyOnChain(provider, pool, proof) {
  if (!pool.verifierAddr) throw new Error('Pool has no verifier address');
  return new Contract(pool.verifierAddr, VERIFIER_ABI[pool.version], providerOf(provider)).verifyProof(proof.pA, proof.pB, proof.pC, proof.pubSignals);
}

/**
 * Sends a withdrawal with a ready proof. The call is chosen by the pool's generation:
 *   V7 / V6: withdraw(pA, pB, pC, root, nullifierHash, recipient, relayer, fee)
 *   V5:      withdraw(pA, pB, pC, root, nullifierHash, recipient)
 * `recipient`, `relayer` and `fee` must be the ones the proof was made for (the contract checks the public signals).
 * Simulated first (opts.simulate = false skips it), so a refusal names its reason without spending gas.
 */
async function withdraw(signer, pool, proof, recipient, opts = {}) {
  if (!isSigner(signer)) throw new Error('withdraw needs an ethers Signer (or use relayWithdraw)');
  const c = poolContract(pool, signer);
  const [root, nullifierHash] = proof.pubSignals;
  const to = getAddress(recipient);
  const overrides = Object.assign(await feeOverrides(signer.provider), opts.overrides || {});
  if (pool.version === 'v8') {
    // the proof carries the extData it was made for (proveWithdraw); the call must repeat it exactly
    const ext = proof.ext;
    if (!ext) throw new Error('This V8 proof carries no extData (make it with proveWithdraw)');
    if (ext.recipient !== to) throw new Error('The proof was made for recipient ' + ext.recipient);
    const args8 = [[proof.pA, proof.pB, proof.pC], root, nullifierHash, [ext.recipient, ext.relayer, ext.fee, ext.paymentRef, ext.destChainId]];
    if (opts.simulate !== false) await c.withdraw.staticCall(...args8);
    const tx8 = await c.withdraw(...args8, overrides);
    const receipt8 = await tx8.wait();
    return { txHash: receipt8.hash, receipt: receipt8 };
  }
  const args = pool.feeVersion
    ? [proof.pA, proof.pB, proof.pC, root, nullifierHash, to, opts.relayer || ZeroAddress, opts.fee !== undefined ? BigInt(opts.fee) : 0n]
    : [proof.pA, proof.pB, proof.pC, root, nullifierHash, to];
  if (opts.simulate !== false) await c.withdraw.staticCall(...args);   // surfaces the pool's reason ("Invalid proof", "Unknown root", …) before any gas is spent
  const tx = await c.withdraw(...args, overrides);
  const receipt = await tx.wait();
  return { txHash: receipt.hash, receipt };
}

/** Thrown (and caught for a retry) when the pool no longer knows the root a proof names. */
const isStaleRoot = (e) => !!(e && (e.staleRoot || /Unknown root/i.test(e.shortMessage || e.message || String(e))));

/**
 * Withdraws one note end to end: finds the deposit, rebuilds the 20-level (V7/V6) or 8-level (V5) path, checks that
 * the note is unspent and the root known, makes the proof, checks it against the verifier, and sends it, from the
 * signer or (opts.viaRelayer) through the network's relayer, in which case a Provider is enough.
 *
 * @param {import('ethers').Signer|import('ethers').Provider} signerOrProvider
 * @param {object} pool          registry pool the note belongs to
 * @param {string|object} note   note text or decodeNote() result
 * @param {string} recipient
 * @param {object} [opts]        { relayer, fee, viaRelayer, circuit (loadCircuit result), circuitOpts, scanOpts, minBlock (the deposit's receipt.blockNumber when withdrawing right after it), log }
 * @returns {Promise<{txHash: string, proof: object, leafIndex: number, relayed: boolean}>}
 */
async function withdrawNote(signerOrProvider, pool, note, recipient, opts = {}) {
  const n = typeof note === 'string' ? decodeNote(note) : note;
  if (n.chainId !== undefined && (n.chainId !== pool.net.chainId || n.address.toLowerCase() !== pool.address.toLowerCase())) throw new Error('This note belongs to another pool (' + n.address + ' on chain ' + n.chainId + ')');
  const provider = providerOf(signerOrProvider);
  if (!provider) throw new Error('withdrawNote needs a Signer with a provider, or a Provider with opts.viaRelayer');
  const viaRelayer = !!opts.viaRelayer;
  if (viaRelayer && !hasRelayer(pool.net)) throw new Error('This network lists no relayer in deployments.json');
  if (!viaRelayer && !isSigner(signerOrProvider)) throw new Error('A Signer is needed to send the withdrawal (or pass opts.viaRelayer)');
  const log = opts.log || (() => {});
  const to = getAddress(recipient);
  const circuit = opts.circuit || await loadCircuit(pool.circuit, opts.circuitOpts);
  const nullifierHash = nullifierFor(pool, n.spendKey, n.viewKey);
  const read = poolContract(pool, provider);

  for (let attempt = 1; ; attempt++) {
    try {
      const scanOpts = Object.assign({}, opts.scanOpts, opts.minBlock !== undefined ? { minBlock: opts.minBlock } : {});
      const { leafIndex, pathElements, pathIndices, root } = await getProofInputsForCommitment(provider, pool, commitmentFor(pool.version, n.spendKey, n.viewKey), scanOpts);
      log(`Found deposit at leaf ${leafIndex} of ${pool.id || pool.address}`);
      // spent or not is read from all the pool's withdrawals, not asked about this note (see fetchSpent)
      if ((await fetchSpent(provider, pool, scanOpts)).has(nullifierHash)) throw new Error('This note is already spent');
      if (!(await read.isKnownRoot(root))) throw Object.assign(new Error('Unknown root'), { staleRoot: true });
      const input = buildWithdrawInput({ version: pool.version, spendKey: n.spendKey, viewKey: n.viewKey, pathElements, pathIndices, root, nullifierHash, recipient: to, relayer: opts.relayer, fee: opts.fee,
        ctx: pool.version === 'v8' ? contextOf(pool) : undefined, nullifierV81: !!pool.nullifierV81, paymentRef: opts.paymentRef, destChainId: pool.net.chainId });
      const proof = await proveWithdraw(input, circuit);
      if (pool.verifierAddr && opts.verifyOnChain !== false && !(await verifyOnChain(provider, pool, proof))) throw new Error('The verifier contract rejects this proof');
      if (viaRelayer) {
        const r = await relayWithdraw(pool, proof, to, { relayer: opts.relayer, fee: opts.fee, paymentRef: proof.ext && proof.ext.paymentRef, fetch: opts.fetch, delay: opts.delay });
        // opts.delay: accepted, not sent yet. Keep the id (it shows the state and can cancel); see relayScheduled().
        if (r.scheduled) return { scheduled: true, id: r.id, notAfter: r.notAfter, proof, leafIndex, relayed: true };
        return { txHash: r.tx, gasUsed: r.gasUsed, proof, leafIndex, relayed: true };
      }
      const { txHash, receipt } = await withdraw(signerOrProvider, pool, proof, to, { relayer: opts.relayer, fee: opts.fee, overrides: opts.overrides });
      return { txHash, receipt, proof, leafIndex, relayed: false };
    } catch (e) {
      if (attempt >= ROOT_RETRIES || !isStaleRoot(e)) throw e;
      log(`The pool no longer knows the root of this proof (more than ${ROOT_HISTORY[pool.version]} newer deposits); proving again (attempt ${attempt + 1} of ${ROOT_RETRIES})`);
    }
  }
}

module.exports = { deposit, commitmentInPool, assertNotDeposited, isSpent, isKnownRoot, verifyOnChain, withdraw, withdrawNote, sendWithGasMargin, feeOverrides, isStaleRoot, ROOT_RETRIES, isSigner, providerOf, poolContract };
