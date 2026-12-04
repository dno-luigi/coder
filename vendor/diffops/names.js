// names — the closed vocabulary, spelled once. §9.1.
//
// NAMES: what a difference is, as evidence. Ten, closed, one word each, attached. §5.1.
// STEPS: the five replay verbs of §9.2 — add, drop, relocate, swap, keep.
//
// The mapping is many-to-one as the specification gives it: add covers justifiednnvtn and
// spuriousnnvtn; drop covers justifieddrp and silentdrft; swap covers reconsideredrtnd and
// stalecrrvr. A step therefore carries both: `step` is what replay executes, `name` is which
// evidence classification produced it.
//
// A recorded conflict, not a decision: §9.2 emits `keep` for a pair that carried forward,
// and §9.5 says a sequence is irredundant when removing any one step stops it reproducing
// the destination. A keep step changes nothing, so removing it always still reproduces. The
// sequence is emitted as §9.2 specifies; reproducibility is checked over the operation steps
// and the basis is stated in the result. Which section governs is the operator's call.
//
// diffops is exempt from the strip: §5.3 makes it a term of art, §5.2 makes DIFFOPS the same
// name. It is never shortened here.

export const NAMES = Object.freeze([
  'reconsideredrtnd',
  'carriedfrwrd',
  'relocated',
  'stalecrrvr',
  'justifiednnvtn',
  'justifieddrp',
  'spuriousnnvtn',
  'silentdrft',
  'justifiedfrctn',
  'monotonevdnc',
]);

export const STEPS = Object.freeze(['add', 'drop', 'relocate', 'swap', 'keep']);

// Measurements of a whole transition. Reported, never stepped.
export const MEASURES = Object.freeze(['justifiedfrctn', 'monotonevdnc']);

const VERB = Object.freeze({
  carriedfrwrd: 'keep',
  reconsideredrtnd: 'swap',
  stalecrrvr: 'swap',
  relocated: 'relocate',
  justifiednnvtn: 'add',
  spuriousnnvtn: 'add',
  justifieddrp: 'drop',
  silentdrft: 'drop',
});

export function verb(name) {
  return VERB[name] ?? null;
}

// §9.4: source, then span start, then step kind, so the same pair always yields the same
// sequence — byte for byte, on any machine.
export function order(steps) {
  return [...steps].sort((a, b) => {
    const source = String(a.source ?? '').localeCompare(String(b.source ?? ''));
    if (source !== 0) return source;
    const start = (a.start ?? 0) - (b.start ?? 0);
    if (start !== 0) return start;
    const step = String(a.step ?? '').localeCompare(String(b.step ?? ''));
    if (step !== 0) return step;
    return String(a.name ?? '').localeCompare(String(b.name ?? ''));
  });
}

// Ten counters, zeros included, so a caller renders the vocabulary rather than whichever
// names this pair happened to produce.
export function tally(steps) {
  const counts = {};
  for (const name of NAMES) counts[name] = 0;
  for (const step of steps ?? []) {
    if (step && Object.prototype.hasOwnProperty.call(counts, step.name)) counts[step.name] += 1;
  }
  return counts;
}
