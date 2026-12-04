// diffops — differential operations. The module that holds WEAVE and RIPPLE. §4.1.
//
// diffops is a term of art and keeps its vowels (§5.3); DIFFOPS is the same name (§5.2).
//
// This is the only place the three are put together, so a caller cannot diff two things that
// were never snapshotted, or trust a sequence that was never measured:
//
//   WEAVE   takes the snapshot        weave.js
//   RIPPLE  derives the steps         ripple.js
//   dspps   proves them               dspps.js
//
// DOMAINS
//
// The core is domain-agnostic. A domain supplies a unit, a reader that emits claims, and a
// content digest for a span. The core supplies neither reader: the text reader lives with
// the text instrument, and a disc reader would live with the disc. A contract stated and a
// reader not supplied is honest; a reader invented here would be a second implementation.
//
// What must not be domain-agnostic is the judgement that a destination was worth reaching.
// This module reports a measured transition. It does not rank one.
//
// One shape. There is no second view of the same steps for older callers: a caller reads the
// steps or it reads nothing.

import { SNAPSHOT, claim, claims, snapshot } from './weave.js';
import { assess, lines } from './ripple.js';
import { measured, replay, reproduces } from './dspps.js';
import { NAMES, STEPS, MEASURES } from './names.js';

export const domains = Object.freeze([
  Object.freeze({
    name: 'text',
    unit: 'char',
    claim: 'a range of the document text, digested over that slice',
    reader: 'supplied by the text instrument, not by the core',
  }),
  Object.freeze({
    name: 'disc',
    unit: 'frame',
    claim: 'a span of PCM frames on a disc, digested over that slice',
    reader: 'not supplied: the core has no disc reader',
  }),
]);

// Accepts a snapshot, a claim array, or an object carrying claims with their sources — and
// refuses material by name, because turning material into claims is a reader's job.
async function build(input, { id, at, domain, unit }) {
  if (input && input.schema === SNAPSHOT) return input;

  if (Array.isArray(input)) {
    return snapshot(input, { id, at, domain, unit });
  }

  if (Array.isArray(input?.claims)) {
    return snapshot(input.claims, {
      id,
      at,
      domain: input.domain ?? domain,
      unit: input.unit ?? unit,
      sources: input.sources ?? [],
    });
  }

  if (Array.isArray(input?.records)) {
    throw new Error('diffops: material goes through its reader first; a report is not a snapshot');
  }

  throw new Error('diffops: expected a snapshot, a claim array, or { claims, sources }');
}

export async function diffops(origin, destination, {
  limit = 1000,
  id = ['t0', 't1'],
  at = [null, null],
  domain = 'text',
  unit = null,
  prove = true,
} = {}) {
  const t0 = await build(origin, { id: id[0] ?? 't0', at: at[0] ?? null, domain, unit });
  const t1 = await build(destination, { id: id[1] ?? 't1', at: at[1] ?? null, domain, unit });

  const assessment = await assess(t0, t1, { limit });

  // Never prove a truncated sequence: that would establish the wrong steps and report the
  // failure as if it were the derivation's.
  const proof = prove && !assessment.cut
    ? await measured(t0, t1, assessment.steps)
    : {
        threshold: 0,
        reproduction: { reproduced: false, attempted: false, reason: 'steps truncated' },
        irredundance: { established: false, basis: 'operation steps', reason: 'steps truncated', redundant: [], required: [], checked: 0 },
      };

  return {
    schema: 'diffops/1',
    origin: assessment.origin,
    destination: assessment.destination,
    exact: assessment.exact,
    unit: assessment.unit,
    counts: assessment.counts,
    summary: assessment.summary,
    residual: assessment.residual,
    containers: assessment.containers,
    steps: assessment.steps,
    cut: assessment.cut,
    proof,
    vocabulary: { names: [...NAMES], steps: [...STEPS], measures: [...MEASURES] },
  };
}

export { claim, claims, snapshot, assess, lines, measured, replay, reproduces, NAMES, STEPS };
