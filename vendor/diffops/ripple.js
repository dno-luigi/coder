// RIPPLE — recursive differential analysis. It reads snapshots; it never takes one. §4.1, §16.3.
//
// The question is not "are these equal" but which operation exists between the states, and
// what is left over once every one has been named.
//
// PAIRING, AND WHY THE ORDER IS THE ARGUMENT
//
// Content first. A claim that still holds its evidence is the same claim wherever it now
// sits — a move, not a drop plus an invention. Pairing by span first reads beautifully when
// nothing shifted and lies on every diff where something did: insert one paragraph and every
// later span slides, so each claim meets its neighbour and every edit looks reconsidered.
//
// Span second, for what content left over. Same span, different content is exactly
// "reconsidered and retained". After that there is nothing left to match, because a span is
// not an identity: two claims can share one, so the span pass is a multimap and pairs in
// order rather than assuming uniqueness.
//
// Within a content bucket, both sides are sorted by span and matched in order, k-th to k-th.
// On a line that is the minimum-movement matching, and it costs a sort instead of a scan per
// claim.
//
// RECURSION
//
// Containment is the container the reader named, segment by segment, so every step carries
// the container it is `within` and the roll-up descends both trees: a container is
// `diverged` when anything beneath it moved. That is how a reader gets from forty steps to
// one section.
//
// MOTION AND POSITION ARE DIFFERENT FACTS
//
// carriedfrwrd      same span, same content, same container — nothing happened (§9.2: keep)
// relocated         same content, different span
// stalecrrvr        same span, same content, different container — stale carryover
// reconsideredrtnd  same span, different content
// justifiednnvtn    new content
// spuriousnnvtn     new instance of content already held
// justifieddrp      gone, and the container it cited is still there
// silentdrft        gone, and the container it cited is gone too

import { span, content, place, fingerprint } from './canon.js';
import { claims as handled } from './weave.js';
import { verb, order, tally } from './names.js';

const byStart = (a, b) =>
  (a.start - b.start) || (a.end - b.end) || String(a.id).localeCompare(String(b.id));

function pair(t0, t1) {
  const pairs = [];
  const used0 = new Set();
  const used1 = new Set();

  const buckets = new Map();
  for (const claim of [...t1.claims].sort(byStart)) {
    const key = content(claim);
    const bucket = buckets.get(key) ?? { list: [], at: 0 };
    bucket.list.push(claim);
    buckets.set(key, bucket);
  }

  for (const claim of [...t0.claims].sort(byStart)) {
    const bucket = buckets.get(content(claim));
    if (!bucket) continue;
    while (bucket.at < bucket.list.length && used1.has(bucket.list[bucket.at].id)) bucket.at += 1;
    if (bucket.at >= bucket.list.length) continue;

    const other = bucket.list[bucket.at];
    bucket.at += 1;
    pairs.push([claim, other]);
    used0.add(claim.id);
    used1.add(other.id);
  }

  const bySpan = new Map();
  for (const claim of t1.claims) {
    if (used1.has(claim.id)) continue;
    const key = span(claim);
    const list = bySpan.get(key) ?? [];
    list.push(claim);
    bySpan.set(key, list);
  }

  for (const claim of [...t0.claims].sort(byStart)) {
    if (used0.has(claim.id)) continue;
    const list = bySpan.get(span(claim));
    if (!list || !list.length) continue;

    const other = list.shift();
    if (used1.has(other.id)) continue;
    pairs.push([claim, other]);
    used0.add(claim.id);
    used1.add(other.id);
  }

  return { pairs, used0, used1 };
}

function step(name, from, to) {
  const anchor = from ?? to;
  return {
    step: verb(name),
    name,
    source: anchor?.source ?? null,
    start: anchor?.start ?? null,
    end: anchor?.end ?? null,
    depth: (to ?? from)?.path?.length ?? 0,
    within: place(to ?? from),
    from: from ?? null,
    to: to ?? null,
  };
}

// Post-order sum by prefix: every ancestor of a container that saw a step saw a change too.
function rollup(steps) {
  const all = new Map();

  for (const at of steps) {
    const parts = at.within ? at.within.split('>') : [];
    for (let i = 0; i <= parts.length; i += 1) {
      const key = parts.slice(0, i).join('>');
      const node = all.get(key) ?? { path: key, depth: i, added: 0, removed: 0, changed: 0, moved: 0 };
      if (at.step === 'add') node.added += 1;
      else if (at.step === 'drop') node.removed += 1;
      else if (at.step === 'swap') node.changed += 1;
      else if (at.step === 'relocate') node.moved += 1;
      all.set(key, node);
    }
  }

  return [...all.values()]
    .map((node) => ({ ...node, diverged: node.added + node.removed + node.changed + node.moved > 0 }))
    .sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path));
}

function brief(snap) {
  return {
    id: snap.id ?? null,
    at: snap.at ?? null,
    domain: snap.domain ?? null,
    unit: snap.unit ?? null,
    sources: (snap.sources ?? []).map((source) => ({ id: source.id, name: source.name ?? null })),
    claims: snap.claims?.length ?? 0,
    digest: snap.digest ?? null,
  };
}

export async function assess(t0, t1, { limit = 1000 } = {}) {
  // A handle is what pairing and replay address a claim by. A caller may hand over bare
  // claims rather than a snapshot, so the snapshot boundary is applied here too: with no
  // handle every claim shares `undefined`, the first pair marks them all used, and the rest
  // disappear from the result without a step saying so.
  const left = { ...t0, claims: handled(t0.claims ?? []) };
  const right = { ...t1, claims: handled(t1.claims ?? []) };

  const { pairs, used0, used1 } = pair(left, right);
  const steps = [];

  for (const [from, to] of pairs) {
    // Single words, because the convention leaves no room for a second: what held.
    const kept = span(from) === span(to);
    const same = (from.hash ?? null) === (to.hash ?? null);
    const here = place(from) === place(to);

    if (kept && same && here) steps.push(step('carriedfrwrd', from, to));
    else if (same) steps.push(step(kept ? 'stalecrrvr' : 'relocated', from, to));
    else steps.push(step('reconsideredrtnd', from, to));
  }

  const alive = new Set((right.sources ?? []).map((source) => source.id));
  const held = new Set(left.claims.map(content));

  for (const claim of left.claims) {
    if (used0.has(claim.id)) continue;
    steps.push(step(alive.has(claim.source) ? 'justifieddrp' : 'silentdrft', claim, null));
  }

  for (const claim of right.claims) {
    if (used1.has(claim.id)) continue;
    steps.push(step(held.has(content(claim)) ? 'spuriousnnvtn' : 'justifiednnvtn', null, claim));
  }

  const ordered = order(steps).map((at, index) => ({ ...at, ordinal: index + 1 }));
  const counts = tally(ordered);

  const destination = right.claims.length;
  const paired = pairs.length;
  counts.justifiedfrctn = destination === 0 ? null : Number((paired / destination).toFixed(3));
  counts.monotonevdnc = counts.justifieddrp === 0 && counts.silentdrft === 0;

  // Equality is a measurement of the whole pair. It is computed before any limit is applied,
  // so a truncated answer cannot report a prefix as the state.
  const exact = (await fingerprint(left.claims)) === (await fingerprint(right.claims));

  const unexplained = ordered.filter((at) => at.name === 'spuriousnnvtn' || at.name === 'silentdrft');
  const cut = ordered.length > limit;

  return {
    schema: 'diffops.diff/1',
    origin: brief(left),
    destination: brief(right),
    exact,
    unit: right.unit ?? left.unit ?? null,
    summary: {
      steps: ordered.length,
      added: ordered.filter((at) => at.step === 'add').length,
      removed: ordered.filter((at) => at.step === 'drop').length,
      changed: ordered.filter((at) => at.step === 'swap').length,
      moved: ordered.filter((at) => at.step === 'relocate').length,
      carried: ordered.filter((at) => at.step === 'keep').length,
      paired,
    },
    counts,
    // The residue, stated as a set: which destination claims could not be derived from the
    // origin's evidence. Text has no signal to subtract, so a sample residual would be a
    // number pretending to be a measurement. §8.1, §8.3.
    residual: {
      exact,
      zero: exact,
      unaccounted: unexplained.length,
      claims: unexplained.map((at) => ({
        name: at.name,
        span: [at.start, at.end],
        kind: at.to?.kind ?? at.from?.kind ?? null,
      })),
      approximate: counts.stalecrrvr > 0,
      truncated: cut,
    },
    containers: rollup(ordered),
    steps: ordered.slice(0, limit),
    cut,
  };
}

// One screen for a terminal or a deck status line. Same numbers the JSON carries.
export function lines(assessment) {
  const counts = assessment.counts ?? {};
  const named = Object.entries(counts)
    .filter(([, value]) => typeof value === 'number' && value !== 0)
    .map(([name, value]) => `${name}×${value}`);

  const out = [
    `diffops · ${assessment.origin.claims} → ${assessment.destination.claims} claim(s) · ${assessment.unit ?? 'unit'}`,
    `exact ${assessment.exact ? 'YES' : 'NO'} · unaccounted ${assessment.residual?.unaccounted ?? 0} · approximate ${assessment.residual?.approximate ? 'YES' : 'NO'}`,
    named.length ? `names: ${named.join('  ')}` : 'names: none',
  ];

  for (const at of (assessment.steps ?? []).slice(0, 40)) {
    const where = at.to ?? at.from;
    out.push(`  ${String(at.ordinal).padStart(3)} ${String(at.step).padEnd(8)} ${at.name.padEnd(16)} ${where?.start ?? '?'}–${where?.end ?? '?'}${at.within ? ` in ${at.within}` : ''}`);
  }
  if (assessment.cut) out.push('  … steps cut');

  return `${out.join('\n')}\n`;
}
