// Brings V9 from a built checkout of latheon-network/Latheon into vendor/ (committed, so the server compiles nothing): the Stylus programs, the
// prover module, contracts/LatheonMoveV9.sol compiled, and the SDK and relayer sources unchanged, in the folders they have there.
//   LATHEON_REPO=/path/to/Latheon node build.mjs          writes vendor/ and vendor/manifest.json (commit, compilers, sha256 of every file)
//   LATHEON_REPO=... node build.mjs --check               builds nothing new: fails if the checkout gives other files than the committed ones
// Before: pq/pool/tools/build.sh, cargo build of pq/latheon-pq for wasm32 (README.md), npm ci in test/native-v8. The .br files are the wasm packed by
// Node's zlib, whose version may differ, so --check compares their unpacked content.
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';
import path from 'node:path';
const HERE = path.dirname(new URL(import.meta.url).pathname), REPO = path.resolve(process.env.LATHEON_REPO || path.join(HERE, '..', '..', '..', 'Latheon')), OUT = path.join(HERE, 'vendor'), CHECK = process.argv.includes('--check');
const sha = (b) => createHash('sha256').update(b).digest('hex'), rd = (p) => readFileSync(path.join(REPO, p)), js = (d) => readdirSync(path.join(REPO, d)).filter((f) => f.endsWith('.js')).map((f) => `${d}/${f}`);
const files = new Map(['pq/relayer/pay.mjs', 'pq/relayer/package.json', 'pq/sdk/package.json', 'sdk/package.json', 'sdk/deployments.json', 'sdk/distribution.js', ...js('pq/sdk/src'), ...js('sdk/src')].map((p) => [p, rd(p)]));
for (const n of ['verifier', 'hybrid-registry', 'hybrid', 'hybrid-router', 'hybrid-pay']) files.set(`programs/${n}.wasm.br`, rd(`pq/pool/build/${n}.wasm.br`));
files.set('latheon_pq.wasm', rd('pq/latheon-pq/target/wasm32-unknown-unknown/release/latheon_pq.wasm'));
const solc = createRequire(path.join(REPO, 'test/native-v8/x.js'))('solc'), settings = { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } };
const out = JSON.parse(solc.compile(JSON.stringify({ language: 'Solidity', sources: { 'LatheonMoveV9.sol': { content: rd('contracts/LatheonMoveV9.sol').toString() } }, settings }), { import: (p) => (existsSync(path.join(REPO, 'contracts', p)) ? { contents: rd('contracts/' + p).toString() } : { error: 'not found' }) }));
const wrong = (out.errors || []).filter((e) => e.severity === 'error'); if (wrong.length) throw new Error(wrong.map((e) => e.formattedMessage).join('\n'));
const c = out.contracts['LatheonMoveV9.sol'].LatheonMoveV9; files.set('LatheonMoveV9.json', Buffer.from(JSON.stringify({ abi: c.abi, bytecode: '0x' + c.evm.bytecode.object, compiler: solc.version(), source: sha(rd('contracts/LatheonMoveV9.sol')) }, null, 1) + '\n'));
const content = (p, b) => sha(p.endsWith('.br') ? brotliDecompressSync(b) : b);
if (CHECK) {
  const m = JSON.parse(readFileSync(path.join(OUT, 'manifest.json'), 'utf8')), bad = [...new Set([...files.keys(), ...Object.keys(m.files)])].filter((p) => !files.has(p) || !m.files[p] || content(p, files.get(p)) !== m.files[p] || content(p, readFileSync(path.join(OUT, p))) !== m.files[p]);
  if (bad.length) { console.error('not what the checkout gives: ' + bad.join(', ')); process.exit(1); } console.log(`vendor/ is what ${m.commit} gives: ${files.size} files`);
} else {
  rmSync(OUT, { recursive: true, force: true }); for (const [p, b] of files) { mkdirSync(path.dirname(path.join(OUT, p)), { recursive: true }); writeFileSync(path.join(OUT, p), b); }
  const commit = execSync(`git -C "${REPO}" rev-parse HEAD`).toString().trim(), dirty = execSync(`git -C "${REPO}" status --porcelain --untracked-files=no`).toString().trim(); if (dirty) console.warn('the checkout has changes:\n' + dirty);
  writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify({ repo: 'https://github.com/latheon-network/Latheon', commit, rustc: execSync('rustc --version').toString().trim(), solc: solc.version(), files: Object.fromEntries([...files].map(([p, b]) => [p, content(p, b)])) }, null, 1) + '\n'); console.log(`${files.size} files from ${commit}`);
}
