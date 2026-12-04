// canon — canonical form, evidence, identity. §16.1, §9.3.
//
// Two different things are called identity here, and conflating them is what made a move
// read as a drop plus an invention:
//
//   evidence — source, span, kind, digest of the span, container. What a claim *is*.
//   handle   — where the claim sits in its snapshot. What a claim is *addressed by*.
//
// `fingerprint` hashes evidence only, so two snapshots holding the same evidence are the
// same state no matter what order they were handed over in. A handle is assigned when the
// claims are taken and is used for one thing: addressing an instance while pairing and
// replaying. It is never hashed, so nothing depends on it being stable.

export function serialize(value) {
  const sorted = (v) => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(sorted);
    const out = {};
    for (const key of Object.keys(v).sort()) out[key] = sorted(v[key]);
    return out;
  };
  return JSON.stringify(sorted(value));
}

const encoder = new TextEncoder();

export async function digest(value) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('canon: no crypto.subtle, so no digest can be claimed');
  const bytes = typeof value === 'string' ? encoder.encode(value) : encoder.encode(serialize(value));
  const hashed = await subtle.digest('SHA-256', bytes);
  const hex = [...new Uint8Array(hashed)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `sha256:${hex}`;
}

// Where the evidence resolves to. Not an identity: two claims can share a span.
export const span = (claim) => `${claim.source}\u0000${claim.start}:${claim.end}`;

// Kind plus span digest. Two claims with the same content are the same evidence twice.
export const content = (claim) => `${claim.kind ?? '∅'}\u0000${claim.hash ?? ''}`;

// The container, as the reader named it. Segments carry sibling position, so a move
// between two same-kind siblings is a move rather than "nothing happened".
export const place = (claim) => (claim.path ?? []).join('>');

// Everything identity is computed over. No handle, by construction.
export function evidence(input) {
  return {
    source: String(input?.source ?? ''),
    start: Number(input?.start ?? 0),
    end: Number(input?.end ?? 0),
    kind: input?.kind ?? null,
    hash: input?.hash ?? null,
    path: Array.isArray(input?.path) ? input.path.map(String) : [],
  };
}

export function claim(input, handle) {
  const base = evidence(input);
  return { id: handle ?? span(base), ...base };
}

const byEvidence = (a, b) =>
  String(a.source).localeCompare(String(b.source)) ||
  a.start - b.start ||
  a.end - b.end ||
  String(a.kind ?? '').localeCompare(String(b.kind ?? '')) ||
  String(a.hash ?? '').localeCompare(String(b.hash ?? '')) ||
  place(a).localeCompare(place(b));

// A total order over evidence, so the digest cannot depend on the reader's order.
export function ordered(list) {
  return [...(list ?? [])].map(evidence).sort(byEvidence);
}

export async function fingerprint(list) {
  return digest(ordered(list));
}
