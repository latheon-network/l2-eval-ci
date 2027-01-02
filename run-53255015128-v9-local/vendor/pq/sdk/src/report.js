// The sales report of a V9 shop (docs/pq-payments-v3-design.md §7). The money is private from the moment of the payment, so
// closing a day moves nothing: it writes down every order, paid or not, with its receipt, and signs the whole.
//
// An accountant needs no access to the shop: each order's text holds its notes, and the pools' events say when they came. What the
// report cannot hide: order numbers follow one another, each report names the fingerprint of the one before and the key that will
// sign the next, and a customer's receipt has the number and the fingerprint of its order.
//
// It shows which payments belong to the shop, so it is for the accountant, not for the public. It has no key that opens money.
// Not reviewed, not audited, local dev chain only.
import { bytes, hex } from './abi.js';
import * as P from './pay.js';
import * as onetime from './onetime.js';

export const REPORT_FORMAT = 'latheon-sales-report/3';
const te = new TextEncoder(), REPORT = 3;
const need = (ok, what) => { if (!ok) throw new Error(what); };
const round = (x) => Math.round((x + Number.EPSILON) * 100) / 100;
/** Tax inside an amount, for a rate in per cent. */
export const taxIn = (amount, rate) => (rate ? round((amount * rate) / (100 + rate)) : 0);
export const reportHash = (prover, text) => hex(prover.keccak(te.encode(text)));
/** What was sold: [[name, how many, sum]], largest sum first. Sales without a list of goods are one line with an empty name. */
export function goodsOf(orders) {
  const m = new Map(), add = (name, n, sum) => { const x = m.get(name) ?? [0, 0]; m.set(name, [x[0] + n, x[1] + sum]); };
  for (const o of orders) if (o.status === 'paid') { const items = o.receipt?.items ?? []; if (items.length) for (const [name, n, price] of items) add(name, n, n * price); else add('', 1, o.price); }
  return [...m].map(([name, [n, sum]]) => [name, n, sum]).sort((a, b) => b[2] - a[2] || (a[0] < b[0] ? -1 : 1));
}
function totalsOf(orders, refunds, rate) {
  const paid = orders.filter((o) => o.status === 'paid'), revenue = paid.reduce((s, o) => s + o.price, 0), refunded = refunds.reduce((s, r) => s + r.amount, 0);
  return { paidOrders: paid.length, unpaidOrders: orders.filter((o) => o.status === 'unpaid').length, reserved: orders.filter((o) => o.status === 'reserved').length, revenue, refunds: refunds.length, refunded, net: revenue - refunded, taxRate: rate, tax: taxIn(revenue - refunded, rate) };
}

/** `w`: the shop's wallet, just scanned. settings: { name, taxId, address, register, taxRate, template }. */
export async function makeReport(w, settings = {}) {
  const { pools, prover } = w, past = w.store.get('reports', []), last = past.at(-1), orders = w.store.get('orders', {}), from = last ? last.to : 0, to = Math.max(w.state.next[2], w.store.get('next-2', 0)), open = last?.open ?? [], rows = [], rate = Number(settings.taxRate || 0);
  need(rate >= 0 && rate < 100, 'The tax rate must be a number from 0 to 99');
  for (const k of [...open, ...Array.from({ length: to - from }, (_, i) => from + i)]) {
    const o = orders[k], late = k < from;
    if (!o) {   // the browser lost its list: the key still finds the money, not the receipt
      const notes = w.state.notes.filter((n) => n.kind === 2 && n.k === k); if (late && !notes.length) continue;
      // An order that lies in the book of a till and is not sold, as far as the shop knows: its first note is named, so anyone can see that nothing came.
      if (!notes.length && w.inBook(k)) { rows.push({ number: k + 1, status: 'reserved', late, price: 0, created: null, paid: null, tx: null, receipt: null, order: null, note: hex(w.out(0, w.lane(2, k).note(0)).slice(1)) }); continue; }
      rows.push({ number: k + 1, status: notes.length ? 'paid' : 'unpaid', late, price: notes.reduce((s, n) => s + n.coins, 0), created: null, paid: null, tx: null, receipt: null, order: null }); continue;
    }
    const ds = pools.depositsOf(w.orderOutputs(o)), paid = !ds.includes(null); if (late && !paid) continue;
    const p = paid ? await w.paymentOf(o) : null; rows.push({ number: k + 1, status: paid ? 'paid' : 'unpaid', late, price: o.price, created: o.time, paid: p ? p.time : null, tx: p ? p.txHash : null, receipt: o.receipt ?? null, order: w.orderText(o) });
  }
  const told = new Set(past.flatMap((x) => x.refunds)), refunds = [];
  for (const [id, x] of Object.entries(w.store.get('refunds', {}))) if (x.done && !told.has(id)) { const o = JSON.parse(x.request.order.order), p = await pools.paymentOf(o.outputs.map((y) => bytes(y))); refunds.push({ number: x.k + 1, amount: x.amount, time: p ? p.time : x.time, tx: p ? p.txHash : null, request: { reference: x.request.reference, orderHash: id, payerKey: x.request.payerKey, root: x.request.root, signature: x.request.signature, order: x.request.order.order } }); }
  const number = past.length + 1, pair = (n) => w.lane(REPORT, n).pair(), closed = w.clock(), shop = Object.fromEntries(['name', 'taxId', 'address', 'register'].map((f) => [f, String(settings[f] ?? '')]));
  const body = { format: REPORT_FORMAT, template: settings.template ?? 'test', number, closed, currency: 'LTH', chainId: String(pools.chainId), contract: pools.contract, shop, firstOrder: from + 1, lastOrder: to, orders: rows, refunds, goods: goodsOf(rows), totals: totalsOf(rows, refunds, rate), previous: last ? last.hash : null, key: hex(pair(number).key), nextKey: hex(pair(number + 1).key) };
  const text = JSON.stringify(body), k = pair(number), signed = { report: text, root: hex(k.root), signature: hex(await k.sign(text, 0)) }, paidNow = new Set(rows.filter((r) => r.status === 'paid').map((r) => r.number - 1));
  const record = { number, closed, to, hash: reportHash(prover, text), totals: body.totals, refunds: refunds.map((r) => r.request.orderHash), open: [...open, ...rows.filter((r) => !r.late && r.status !== 'paid').map((r) => r.number - 1)].filter((n) => !paidNow.has(n)).slice(-500) };
  return { report: body, signed, record };
}

/** Reads a report file's data; null when it is none. */
export function readReport(prover, signed) { try { const r = JSON.parse(signed.report); return r.format === REPORT_FORMAT ? { ...r, hash: reportHash(prover, signed.report) } : null; } catch { return null; } }
/**
 * What an accountant's computer checks, with the pools' own events and nothing from the shop. Returns what is wrong as [text, ...values];
 * an empty list means that everything matches.
 */
export async function checkReport(pools, signed) {
  const { prover, host } = pools, r = readReport(prover, signed), bad = []; if (!r) return [['This is not a sales report']];
  if (r.chainId !== String(pools.chainId) || r.contract !== pools.contract) return [['This report is from another network']];
  if (!onetime.verify(prover, { key: r.key, root: signed.root, text: signed.report, signature: signed.signature, recover: host.recover })) bad.push(['The signature of the report is wrong']);
  if (JSON.stringify(totalsOf(r.orders, r.refunds, r.totals.taxRate)) !== JSON.stringify(r.totals) || JSON.stringify(goodsOf(r.orders)) !== JSON.stringify(r.goods)) bad.push(['The totals do not add up']);
  const fresh = r.orders.filter((o) => !o.late).map((o) => o.number), seen = new Set(), notes = new Set(), q = { chainId: pools.chainId, contract: pools.contract, denominations: pools.coins };
  for (let n = r.firstOrder; n <= r.lastOrder; n++) if (!fresh.includes(n)) bad.push(['Order {0} is missing', n]);
  await pools.sync({}); const payment = (ds) => ds.every(Boolean);
  for (const o of r.orders) {
    if (seen.has(o.number) || (o.late && o.number >= r.firstOrder)) bad.push(['Order {0} is listed twice', o.number]); seen.add(o.number);
    if (o.status === 'reserved') { let d = null; try { d = P.decodeOutput(new Uint8Array([0, ...bytes(o.note)])); } catch { bad.push(['Order {0} does not match the network', o.number]); } if (d && pools.list.some((p) => p.at?.get(d.classic)?.time < r.closed)) bad.push(['Order {0} was paid, but the report says it was not', o.number]); continue; }
    if (!o.order) { bad.push(['Order {0} has no receipt: the shop lost its list', o.number]); continue; }
    try {
      const x = P.readOrder(prover, o.order, { ...q, hash: P.orderHash(prover, o.order), price: o.price }), ds = pools.depositsOf(x.outputs);
      need(JSON.stringify(x.receipt ?? null) === JSON.stringify(o.receipt) && (!x.receipt || x.receipt.number === o.number) && x.time === o.created, 'x');
      for (const y of x.outputs) { const id = hex(y); need(!notes.has(id), 'x'); notes.add(id); }
      if (o.status === 'paid') need(payment(ds) && ds.some((d) => d.time === o.paid), 'x');
      else if (payment(ds) && Math.max(...ds.map((d) => d.time)) < r.closed) bad.push(['Order {0} was paid, but the report says it was not', o.number]);
    } catch { bad.push(['Order {0} does not match the network', o.number]); }
  }
  for (const f of r.refunds) {
    try {
      const x = P.readOrder(prover, f.request.order, { ...q, hash: f.request.orderHash, price: f.amount }); need(payment(pools.depositsOf(x.outputs)), 'x');
      need(onetime.verify(prover, { key: f.request.payerKey, root: f.request.root, text: P.refundText({ ...q, reference: f.request.reference, amount: f.amount, orderHash: f.request.orderHash }), signature: f.request.signature, recover: host.recover }), 'x');
    } catch { bad.push(['The refund for order {0} does not match the network', f.number]); }
  }
  return bad;
}
/** Several reports of one shop, in any order: each must continue the one before. */
export function checkChain(reports) {
  const l = reports.slice().sort((a, b) => a.number - b.number), bad = [];
  for (let i = 1; i < l.length; i++) if (l[i].number !== l[i - 1].number + 1 || l[i].previous !== l[i - 1].hash || l[i].key !== l[i - 1].nextKey || l[i].firstOrder !== l[i - 1].lastOrder + 1) bad.push(['Report {0} does not follow report {1}', l[i].number, l[i - 1].number]);
  return bad;
}
/** Does a customer's receipt (the signed order) stand in the report with the same goods and price? */
export const receiptIn = (report, orderText) => report.orders.find((o) => o.order === orderText) ?? null;
