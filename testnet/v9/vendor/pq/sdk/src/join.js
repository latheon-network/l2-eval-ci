// Joining many small notes into few larger ones: a payment to oneself (docs/pq-payments-v3-design.md §14).
//
// A shop collects a pile of small notes during a day, and a payment or refund takes at most 16. The plan below says
// which notes to put together. Each payment is made like any other (pay.js, the relayer); it costs the owner nothing
// but the time of the proofs.
//
// Not reviewed, not audited, local dev chain only.

/** The most notes, at most `slots`, that make exactly one larger note: { size, take: count per size }, or null. */
function bestMerge(counts, den, slots) {
  // From the smallest size up. What is not a whole number of the next size's notes can never become one, so few sums remain.
  let states = new Map([['0,0', { sum: 0n, n: 0, take: den.map(() => 0) }]]), best = null;
  for (let i = den.length - 1; i > 0; i--) {
    const next = new Map();
    for (const s of states.values()) for (let k = 0; k <= Math.min(counts[i], slots - s.n); k++) {
      const sum = s.sum + BigInt(k) * den[i], n = s.n + k;
      if (sum > den[0]) break;
      if (sum % den[i - 1] !== 0n || next.has(`${sum},${n}`)) continue;
      next.set(`${sum},${n}`, { sum, n, take: s.take.map((x, j) => (j === i ? k : x)) });
    }
    for (const s of next.values()) {
      const size = den.indexOf(s.sum);
      if (size >= 0 && size < i && s.n > 1 && (!best || s.n > best.n || (s.n === best.n && size < best.size))) best = { size, n: s.n, take: s.take };
    }
    states = next;
  }
  return best;
}

/**
 * One round of joining. `notes`: unspent notes, each with its `pool` index; `denominations`: descending, each dividing
 * the one before. Returns [{ notes, outputs }]: the notes each payment spends and the pools of its new notes. No note is
 * in two payments, so they can be proven and sent one after another. New notes can be joined again in the next
 * round, once they are in the pools; an empty answer means that the money is in as few notes as possible.
 */
export function planJoins(notes, denominations, { maxNotes = 16, maxPayments = Infinity } = {}) {
  const den = denominations.map(BigInt);
  if (den.some((d, i) => d <= 0n || (i && (den[i - 1] <= d || den[i - 1] % d !== 0n)))) throw new Error('sizes must descend, each dividing the one before');
  if (!Number.isInteger(maxNotes) || maxNotes < 2) throw new Error('a payment that joins needs at least two notes');
  const left = den.map(() => []);
  for (const n of notes) { if (!left[n.pool]) throw new Error('unknown pool'); left[n.pool].push(n); }
  const plan = [];
  while (plan.length < maxPayments) {
    const used = [], outputs = [];
    for (let m; (m = bestMerge(left.map((l) => l.length), den, maxNotes - used.length));) {
      m.take.forEach((k, i) => used.push(...left[i].splice(0, k))); outputs.push(m.size);
    }
    if (!used.length) break;
    plan.push({ notes: used.sort((a, b) => a.pool - b.pool), outputs: outputs.sort((a, b) => a - b) });
  }
  return plan;
}
