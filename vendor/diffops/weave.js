// WEAVE — the snapshot creator, and only that. §4.1, §16.2.
//
// WEAVE takes claims. It does not know what a claim came from: no document, no report, no
// file, no parse. Turning material into claims is a reader's job, and the reader lives with
// the instrument that reads the material. That is what keeps one snapshot implementation
// serving text now and a disc later.
//
// A snapshot is frozen once taken. RIPPLE reads it; nothing edits it.
//
// Handles are assigned here, once, by position: unique inside the snapshot by construction,
// so pairing and replay always have somewhere to point. They are not hashed. §9.3.

import { claim as canonical, fingerprint } from './canon.js';

export const SNAPSHOT = 'diffops.snapshot/1';

export function claim(input) {
  return Object.freeze(canonical(input));
}

export function claims(list) {
  return Object.freeze((list ?? []).map((input, position) =>
    Object.freeze(canonical(input, `${String(input?.source ?? '')}#${position}`))));
}

// `sources` is what the caller knows about where the evidence lives: one entry per container
// — a document, a disc — with its own digest marking which state of it was read. A source
// absent from the destination is what makes a citation unresolvable: silent drift, not a
// justified drop.
export async function snapshot(list, {
  id = 't0',
  at = null,
  domain = 'text',
  unit = 'unit',
  sources = [],
} = {}) {
  const frozen = claims(list);

  return Object.freeze({
    schema: SNAPSHOT,
    id,
    at,
    domain,
    unit,
    sources: Object.freeze((sources ?? []).map((source) => Object.freeze({ ...source }))),
    claims: frozen,
    digest: await fingerprint(frozen),
  });
}

// What a replay is checked against: the evidence, nothing else. Two snapshots holding the
// same evidence are the same state whatever order they arrived in.
export async function identity(snap) {
  return fingerprint(snap?.claims ?? []);
}
