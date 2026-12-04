import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { diffops, replay, type Claim, type Step } from '../vendor/diffops/diffops.js';
import { blobAt, digestContent, type SnapshotSource } from './reader.js';
import { transitionInputs } from './transition.js';

// Sonified diffops: any input, one take per side, and a null test on the transition.
//
// WEAVE   the claims (this file's reader, plus the vendored snapshot)
// RIPPLE  the operations between two claim sets (vendored assess)
// dspps   replay and irredundance (vendored), measured here in the signal domain
// TRNV    the transport: each claim becomes a tone, so a state is a take and a
//         transition is something you can play, subtract and listen to
// PULSE   the readout: RMS, peak, residual in dBFS, and which operations are audible
//
// The point is not to make a pleasant sound. It is that a proof which is only true in the
// claim domain can be checked in a second domain with a different failure mode: if the
// replayed claim set is the destination claim set, the two renderings subtract to exact
// digital silence, sample for sample. If a single operation is dropped and the residual
// comes back silent too, that operation was not carrying anything — irredundance, heard.
//
// The mapping is deterministic and stateless: a claim's digest picks its pitch, timbre and
// phase, its span picks its length, and the order is canonical. Nothing is sampled from a
// clock or a random source, so the same claims render to the same samples on any machine —
// which is what makes silence in the null test mean something.
//
// The one way this domain can lie is a collision: two claims that render to the same samples
// make a dropped operation inaudible without making it removable. So the voice is wide (a
// digest picks a point in pitch x timbre x phase, not a note on a five-step scale), and the
// control check reports every silent entry as either removable or collided rather than
// letting silence stand for a finding it cannot support.

export const SAMPLE_RATE = 8000;

// How many operations the control check replays by default. Each one costs a replay and a
// render, so the check is capped; the cap is reported, never implied, and it is an option
// because a short transition can afford to be checked in full.
export const DEFAULT_CONTROL_LIMIT = 8;

const MAX_CLAIMS = 192;
const MIN_BLOCK = 64;
const AMPLITUDE = 0.32;

// Chromatic pitches: three octaves of semitones above G2. The previous table read a digest
// as one of five scale degrees over three octaves, so a 165-operation transition rendered
// through fifteen tones and five of its operations were inaudible purely because another
// operation already held their pitch and length.
const PITCH_STEPS = 36;
const PITCH_BASE = 98;

// Each timbre is a partial recipe; none is a scalar multiple of another, so two claims at the
// same pitch but different timbres are different waveforms rather than the same tone at two
// volumes.
const TIMBRE_PARTIALS: readonly (readonly number[])[] = [
  [1, 0.35, 0.12],
  [1, 0.5, 0.25, 0.12],
  [1, 0, 0.4],
  [1, 0.25, 0.25, 0.25],
  [1, 0.6, 0, 0.3],
  [0.8, 1, 0.2],
  [1, 0.15, 0.5, 0.05, 0.1],
  [1, 0.4, 0.1, 0.4],
];

// Phase comes from digest bits neither the pitch nor the timbre derivation reads, so two
// claims that land on the same pitch and timbre still start their waveforms apart. It is a
// full 16-bit dimension rather than a handful of offsets because the voice space has to stay
// far larger than the claims a transition can hold: at 64 phases, a 500-claim transition hit
// about seven birthday collisions, and each one is an operation the ear cannot resolve.
const PHASE_STEPS = 65536;

// pitch x timbre x phase, times whatever the span dictates for length.
export const VOICE_SPACE = PITCH_STEPS * TIMBRE_PARTIALS.length * PHASE_STEPS;

// A side of the transition, whichever reader produced it: a file's blocks or a tree's hunks.
// `size` is the content the side accounts for, in bytes, and the digest is derived from its
// sources rather than from one blob, because a tree has many.
export type SonifyInput = {
  name: string;
  size: number;
  claims: Claim[];
  sources: SnapshotSource[];
};

function totalBytes(sources: SnapshotSource[]): number {
  return sources.reduce((sum, source) => sum + (source.bytes ?? 0), 0);
}

// A single-source side keeps that source's digest; a tree is digested over its paths and their
// digests, so two revisions of the same tree share a digest and two different trees do not.
function sideDigest(side: SonifyInput): string {
  const only = side.sources[0];
  if (side.sources.length === 1) return only?.digest ?? '';
  return digestContent(side.sources.map(source => `${source.id}\u0000${source.digest}`).join('\n'));
}

// What the byte-derived destination take found when it went looking for the spans the reader
// reported. These are observations, not verdicts: a mismatch is a fact about the reader.
export type SegmentationReport = {
  destination: 'git show';
  files: number;
  claims: number;
  span_outside_file: string[];
  tiling_gap: string[];
  hash_disagreement: string[];
  note: string;
};

export type CommitPair = {
  a: SonifyInput;
  b: SonifyInput;
  // The same destination, read back out of the tree. The proof runs on `b`; the take is
  // rendered from this so that the null test compares the claims against the bytes.
  renderB: SonifyInput;
  segmentation: SegmentationReport;
};

// The destination take, built from the tree's bytes rather than from the claims being checked.
// Each claim's span is read as a byte range into `git show <rev>:<path>`, and the voice comes
// from the slice that comes back. If the reader produced those spans correctly, the byte take
// is the claim take and the null test is silent; if a span is off, or the file is not tiled end
// to end, the residual is not. That is the whole point: a silence that could only be produced
// by reading the tree the same way the claims did would prove nothing about the reading.
async function destinationFromBytes(
  cwd: string,
  rev: string,
  side: SonifyInput,
): Promise<{ side: SonifyInput; report: SegmentationReport }> {
  const bySource = new Map<string, Claim[]>();
  for (const claim of side.claims) {
    const list = bySource.get(claim.source) ?? [];
    list.push(claim);
    bySource.set(claim.source, list);
  }

  const claims: Claim[] = [];
  const spanOutsideFile: string[] = [];
  const tilingGap: string[] = [];
  const hashDisagreement: string[] = [];
  let size = 0;

  for (const [source, list] of [...bySource].sort((left, right) => left[0].localeCompare(right[0]))) {
    const name = side.sources.find(entry => entry.id === source)?.name ?? source;
    const bytes = (await blobAt(cwd, rev, name)) ?? Buffer.alloc(0);
    size += bytes.length;

    let cursor = 0;
    for (const claim of [...list].sort((left, right) => left.start - right.start || left.end - right.end)) {
      if (claim.start !== cursor) tilingGap.push(`${name}:${cursor}->${claim.start}`);
      if (claim.end > bytes.length) spanOutsideFile.push(`${name}:${claim.start}-${claim.end} of ${bytes.length}`);
      const slice = bytes.subarray(claim.start, Math.min(claim.end, bytes.length));
      const hash = digestContent(slice);
      if (hash !== claim.hash) hashDisagreement.push(`${name}:${claim.start}-${claim.end}`);
      claims.push({ ...claim, hash });
      cursor = Math.max(cursor, claim.end);
    }
    if (cursor !== bytes.length) tilingGap.push(`${name}:${cursor}!=${bytes.length}`);
  }

  const disagreements = spanOutsideFile.length + tilingGap.length + hashDisagreement.length;
  const report: SegmentationReport = {
    destination: 'git show',
    files: bySource.size,
    claims: claims.length,
    span_outside_file: spanOutsideFile,
    tiling_gap: tilingGap,
    hash_disagreement: hashDisagreement,
    note: disagreements === 0
      ? `all ${claims.length} claim(s) across ${bySource.size} file(s) are byte-exact slices of the destination tree, so a silent null test also vouches for the spans that produced them`
      : `${disagreements} of ${claims.length} claim(s) do not line up with the bytes on disk (${spanOutsideFile.length} span(s) past the end, ${tilingGap.length} tiling gap(s), ${hashDisagreement.length} hash disagreement(s)); the destination take is therefore not the claim take`,
  };
  return { side: { name: side.name, size, claims, sources: side.sources }, report };
}

// The commit reader is the one that feeds the transition evidence: the same hunk-level claims
// the verifier accounts its operations against, for the origin side the take is replayed from.
// The destination side is not taken from those claims; it is read back out of the tree.
export async function readCommits(
  cwd: string,
  from: string,
  to: string,
): Promise<CommitPair> {
  const { origin, destination } = await transitionInputs(cwd, from, to);
  const a: SonifyInput = { name: from, size: totalBytes(origin.sources), claims: origin.claims, sources: origin.sources };
  const derived = await destinationFromBytes(cwd, to, {
    name: to,
    size: totalBytes(destination.sources),
    claims: destination.claims,
    sources: destination.sources,
  });
  return { a, b: { name: to, size: totalBytes(destination.sources), claims: destination.claims, sources: destination.sources }, renderB: derived.side, segmentation: derived.report };
}

// Block boundaries are a power of two derived from the input length, so a small edit moves
// the size at most one step and the earlier boundaries stay put. That is what keeps an
// appended line a one-operation transition instead of a wholesale re-blocking.
function blockSizeFor(length: number): number {
  const target = Math.max(MIN_BLOCK, Math.ceil(length / MAX_CLAIMS));
  return 1 << Math.ceil(Math.log2(target));
}

export function readBytes(name: string, bytes: Buffer): SonifyInput {
  // One subject, two states. Naming the source after the file would make comparing v1.txt
  // with v2.txt read as a relocation of every block, when it is one subject changing; the
  // filename belongs in the input metadata, not in the claim's identity.
  const source = 'bytes:subject';
  const size = blockSizeFor(bytes.length);
  const claims: Claim[] = [];
  for (let start = 0; start < bytes.length; start += size) {
    const end = Math.min(start + size, bytes.length);
    claims.push({
      source,
      start,
      end,
      kind: 'bytes',
      hash: digestContent(bytes.subarray(start, end)),
      path: [],
    });
  }
  return {
    name,
    size: bytes.length,
    claims,
    sources: [{ id: source, name, unit: 'byte', bytes: bytes.length, digest: digestContent(bytes) }],
  };
}

type Seed = { pitch: number; timbre: number; phase: number };

// Three disjoint slices of the digest, so the pitch, timbre and phase of a claim vary
// independently of one another.
function seedOf(hash: string | null): Seed {
  const hex = String(hash ?? '').replace(/^sha256:/, '');
  const low = Number.parseInt(hex.slice(0, 8), 16) || 0;
  const high = Number.parseInt(hex.slice(8, 16), 16) || 0;
  return {
    pitch: low % PITCH_STEPS,
    timbre: (high >>> 16) % TIMBRE_PARTIALS.length,
    phase: (high & 0xffff) % PHASE_STEPS,
  };
}

function durationOf(claim: Claim): number {
  const bytes = Math.max(0, claim.end - claim.start);
  return Math.min(0.14, 0.05 + bytes / 1600);
}

export type Voice = {
  frequency: number;
  pitch: number;
  timbre: number;
  phase: number;
  samples: number;
  // Everything that determines the rendered segment, as the exact integers the digest chose.
  // Two claims with different digests but the same key are the collision this file has to be
  // able to see, so the key must not round any of those choices away.
  key: string;
};

export function voiceOf(claim: Claim, sampleRate = SAMPLE_RATE): Voice {
  const seed = seedOf(claim.hash);
  const frequency = PITCH_BASE * 2 ** (seed.pitch / 12);
  // Position is part of the voice. A relocation keeps a claim's bytes and changes only where
  // they sit; a transport that read the digest alone would play the moved block exactly where
  // it used to be and call a required operation removable. Shifting the phase by the span
  // makes the move audible without changing what an unmoved claim sounds like.
  const phaseIndex = (seed.phase + claim.start * 7 + claim.end * 13) % PHASE_STEPS;
  const phase = (phaseIndex / PHASE_STEPS) * 2 * Math.PI;
  const samples = Math.max(1, Math.round(durationOf(claim) * sampleRate));
  return {
    frequency,
    pitch: seed.pitch,
    timbre: seed.timbre,
    phase,
    samples,
    key: `${seed.pitch}:${seed.timbre}:${phaseIndex}:${samples}`,
  };
}

function canonicalOrder(a: Claim, b: Claim): number {
  return a.source.localeCompare(b.source)
    || a.start - b.start
    || a.end - b.end
    || String(a.hash ?? '').localeCompare(String(b.hash ?? ''));
}

// A take: one voice per claim, in canonical order, with a short fade so the boundaries do not
// click. Two identical claim sets render to identical samples by construction.
export function render(claims: Claim[], sampleRate = SAMPLE_RATE): Float64Array {
  const ordered = [...claims].sort(canonicalOrder);
  const voices = ordered.map(claim => voiceOf(claim, sampleRate));
  const total = voices.reduce((sum, voice) => sum + voice.samples, 0);
  const signal = new Float64Array(total);
  const fade = Math.max(1, Math.round(0.006 * sampleRate));

  let at = 0;
  voices.forEach(voice => {
    const partials = TIMBRE_PARTIALS[voice.timbre] ?? [1];
    const norm = partials.reduce((sum, amplitude) => sum + Math.abs(amplitude), 0) || 1;
    for (let i = 0; i < voice.samples; i += 1) {
      const seconds = i / sampleRate;
      const envelope = Math.min(1, i / fade, (voice.samples - i) / fade);
      let wave = 0;
      for (let partial = 0; partial < partials.length; partial += 1) {
        const amplitude = partials[partial] ?? 0;
        const harmonic = 2 * Math.PI * voice.frequency * (partial + 1) * seconds + voice.phase;
        wave += amplitude * Math.sin(harmonic);
      }
      signal[at + i] = (AMPLITUDE * envelope * wave) / norm;
    }
    at += voice.samples;
  });

  return signal;
}

export function stats(signal: Float64Array): { rms: number; peak: number } {
  if (!signal.length) return { rms: 0, peak: 0 };
  let sum = 0;
  let peak = 0;
  for (const value of signal) {
    sum += value * value;
    peak = Math.max(peak, Math.abs(value));
  }
  return { rms: Math.sqrt(sum / signal.length), peak };
}

const round = (value: number, places = 6): number => Number(value.toFixed(places));
const dbfs = (rms: number): number => (rms === 0 ? -240 : round(20 * Math.log10(rms), 2));

function compare(a: Float64Array, b: Float64Array): {
  signal: Float64Array;
  rms: number;
  peak: number;
  correlation: number;
  length_mismatch: boolean;
} {
  const length = Math.max(a.length, b.length);
  const signal = new Float64Array(length);
  let sum = 0;
  let peak = 0;
  let ab = 0;
  let aa = 0;
  let bb = 0;

  for (let i = 0; i < length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    const difference = x - y;
    signal[i] = difference;
    sum += difference * difference;
    peak = Math.max(peak, Math.abs(difference));
    ab += x * y;
    aa += x * x;
    bb += y * y;
  }

  return {
    signal,
    rms: length ? Math.sqrt(sum / length) : 0,
    peak,
    correlation: aa && bb ? round(ab / Math.sqrt(aa * bb)) : 0,
    length_mismatch: a.length !== b.length,
  };
}

function wav(signal: Float64Array, sampleRate: number): Buffer {
  const data = Buffer.alloc(signal.length * 2);
  for (let i = 0; i < signal.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, signal[i] ?? 0));
    data.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// The operations themselves as a take: one tone per operation, so the difference has a sound
// separate from the states it sits between.
function operationTones(steps: Step[]): Claim[] {
  return steps.filter(step => step.step !== 'keep').map((step, index) => {
    const ordinal = step.ordinal ?? index + 1;
    const anchor = step.to ?? step.from;
    return {
      source: `op:${step.name}`,
      start: ordinal,
      end: ordinal + 1,
      kind: step.name,
      hash: digestContent(`${step.name}:${ordinal}:${anchor?.start ?? 0}:${anchor?.end ?? 0}`),
      path: [],
    };
  });
}

// A claim set as a multiset of identities: order does not matter, membership does. Used to
// ask whether dropping an operation still reproduces the destination, which is the question
// silence in a control entry is supposed to answer.
function claimKeys(claims: Claim[]): string[] {
  return claims.map(claim => [
    claim.source,
    claim.start,
    claim.end,
    claim.kind ?? '',
    claim.hash ?? '',
    claim.path.join('/'),
  ].join('\u0000')).sort();
}

function sameClaims(a: Claim[], b: Claim[]): boolean {
  const left = claimKeys(a);
  const right = claimKeys(b);
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

function collisionReport(claims: Claim[]): {
  voices: number;
  distinct: number;
  claims: number;
  collisions: number;
  note: string;
} {
  const byKey = new Map<string, Set<string>>();
  for (const claim of claims) {
    const key = voiceOf(claim).key;
    const seen = byKey.get(key) ?? new Set<string>();
    seen.add(String(claim.hash ?? ''));
    byKey.set(key, seen);
  }
  let collisions = 0;
  for (const hashes of byKey.values()) if (hashes.size > 1) collisions += hashes.size - 1;
  const operation = `${claims.length} claim(s) across ${byKey.size} voice(s) of ${VOICE_SPACE} (${PITCH_STEPS} pitches x ${TIMBRE_PARTIALS.length} timbres x ${PHASE_STEPS} phases, length from span)`;
  return {
    voices: VOICE_SPACE,
    distinct: byKey.size,
    claims: claims.length,
    collisions,
    note: collisions === 0
      ? `${operation}; every claim occupies its own voice, so a silent control entry cannot be a tone collision`
      : `${operation}; ${collisions} claim(s) share a voice with a claim of a different digest, so a silent control entry below may be a collision rather than a removable step`,
  };
}

export type SonifiedTransition = {
  schema_version: 1;
  input: {
    a: { name: string; bytes: number; claims: number; digest: string };
    b: { name: string; bytes: number; claims: number; digest: string };
  };
  operations: { count: number; summary: Record<string, number>; names: string[]; truncated: boolean };
  proof: { reproduced: boolean; required: number; checked: number; redundant: number };
  trnv: {
    sample_rate: number;
    seconds: number;
    takes: { a: string; b: string; replayed: string; residual: string; diff: string };
  };
  // Present for a commit pair only: what the byte-derived destination take found when it read
  // the tree instead of trusting the claims.
  segmentation?: SegmentationReport;
  pulse: {
    a: { rms: number; peak: number };
    b: { rms: number; peak: number };
    null_test: {
      exact: boolean;
      residual_rms: number;
      residual_peak: number;
      residual_dbfs: number;
      correlation: number;
      length_mismatch: boolean;
    };
    control: {
      cap: number;
      checked: number;
      total: number;
      complete: boolean;
      audible: number;
      removable: number;
      collisions: number;
      entries: {
        ordinal: number;
        name: string;
        residual_rms: number;
        audible: boolean;
        removable: boolean;
        collision: boolean;
      }[];
      note: string;
    };
    // How much room the transition's claims have to be heard in, and whether any of them use
    // it up. A silent control entry is a removable step only when no claim in the transition
    // shares its voice with a claim of a different digest.
    resolution: {
      voices: number;
      distinct: number;
      claims: number;
      collisions: number;
      note: string;
    };
  };
  limitation: string;
};

export async function sonify(
  a: SonifyInput,
  b: SonifyInput,
  outDir: string,
  options: { controlLimit?: number; domain?: string; unit?: string; renderAgainst?: SonifyInput } = {},
): Promise<SonifiedTransition> {
  const result = await diffops(
    { claims: a.claims, sources: a.sources },
    { claims: b.claims, sources: b.sources },
    { domain: options.domain ?? 'bytes', unit: options.unit ?? 'block', limit: 400 },
  );

  const signalA = render(a.claims);
  // The take the proof is held against. For a commit pair this is the destination read from
  // the tree, so the operations and the proof stay in the claim domain while the signal comes
  // from bytes; a silent null test then also says the claims were cut where the bytes are.
  const signalB = render((options.renderAgainst ?? b).claims);
  const replayedClaims = replay({ claims: a.claims, sources: a.sources }, result.steps).claims;
  const replayed = render(replayedClaims);
  const nullTest = compare(replayed, signalB);

  // Removing one operation and rendering again is irredundance measured by ear: if the
  // residual is still silence, either that operation carried nothing (removable) or the
  // rendering could not tell its claim from another claim's (a collision). Silence alone
  // cannot distinguish the two, so each silent entry is asked the claim-domain question
  // too, and reported as the answer rather than as the sound.
  // This is the expensive part, so it is capped; the cap is carried in the result as
  // checked-of-total rather than being left for a reader to infer from the array length.
  const requested = options.controlLimit;
  const controlLimit = typeof requested === 'number' && Number.isFinite(requested) && requested >= 0
    ? Math.floor(requested)
    : DEFAULT_CONTROL_LIMIT;
  const operations = result.steps.filter(step => step.step !== 'keep');
  const sampled = operations.slice(0, controlLimit);

  const controlEntries = sampled.map(step => {
    const without = result.steps.filter(entry => entry.ordinal !== step.ordinal);
    const withoutClaims = replay({ claims: a.claims, sources: a.sources }, without).claims;
    const residual = compare(render(withoutClaims), signalB);
    const audible = residual.rms > 0;
    const removable = sameClaims(withoutClaims, b.claims);
    return {
      ordinal: step.ordinal ?? 0,
      name: step.name,
      residual_rms: round(residual.rms),
      audible,
      removable,
      collision: !audible && !removable,
    };
  });

  const audible = controlEntries.filter(entry => entry.audible).length;
  const removable = controlEntries.filter(entry => entry.removable).length;
  const collisions = controlEntries.filter(entry => entry.collision).length;

  const coverage = sampled.length === operations.length
    ? `all ${operations.length} operation(s) were replayed without their own step`
    : `the control check covered the first ${sampled.length} of ${operations.length} operation(s) (cap ${controlLimit}); ${operations.length - sampled.length} were not replayed`;
  const verdicts = sampled.length === 0
    ? 'no operation could be dropped'
    : `${audible} changed the rendering, ${removable} left the destination unchanged when dropped, ${collisions} were inaudible although the destination changed`;

  const control = {
    cap: controlLimit,
    checked: sampled.length,
    total: operations.length,
    complete: sampled.length === operations.length,
    audible,
    removable,
    collisions,
    entries: controlEntries,
    note: collisions === 0
      ? `${coverage}: ${verdicts}`
      : `${coverage}: ${verdicts}; a collision is a step the rendering could not resolve, not a step that can be removed`,
  };

  // The voice report covers every claim the transition could put on the wire, so a collision
  // anywhere in it is visible next to the entries it could have deafened.
  const resolution = collisionReport([...a.claims, ...b.claims, ...replayedClaims]);

  await mkdir(outDir, { recursive: true });
  const takes = {
    a: path.join(outDir, 'take-a.wav'),
    b: path.join(outDir, 'take-b.wav'),
    replayed: path.join(outDir, 'take-replayed.wav'),
    residual: path.join(outDir, 'residual.wav'),
    diff: path.join(outDir, 'diff.wav'),
  };
  await writeFile(takes.a, wav(signalA, SAMPLE_RATE));
  await writeFile(takes.b, wav(signalB, SAMPLE_RATE));
  await writeFile(takes.replayed, wav(replayed, SAMPLE_RATE));
  await writeFile(takes.residual, wav(nullTest.signal, SAMPLE_RATE));
  await writeFile(takes.diff, wav(render(operationTones(result.steps)), SAMPLE_RATE));

  const names = [...new Set(result.steps.filter(step => step.step !== 'keep').map(step => step.name))].sort();

  return {
    schema_version: 1,
    input: {
      a: { name: a.name, bytes: a.size, claims: a.claims.length, digest: sideDigest(a) },
      b: { name: b.name, bytes: b.size, claims: b.claims.length, digest: sideDigest(b) },
    },
    operations: {
      count: result.steps.filter(step => step.step !== 'keep').length,
      summary: result.summary,
      names,
      truncated: result.cut,
    },
    proof: {
      reproduced: result.proof.reproduction.reproduced,
      required: result.proof.irredundance.required,
      checked: result.proof.irredundance.checked,
      redundant: result.proof.irredundance.redundant.length,
    },
    trnv: {
      sample_rate: SAMPLE_RATE,
      seconds: round(signalA.length / SAMPLE_RATE, 3),
      takes,
    },
    pulse: {
      a: { rms: round(stats(signalA).rms), peak: round(stats(signalA).peak) },
      b: { rms: round(stats(signalB).rms), peak: round(stats(signalB).peak) },
      null_test: {
        exact: nullTest.peak === 0 && !nullTest.length_mismatch,
        residual_rms: round(nullTest.rms),
        residual_peak: round(nullTest.peak),
        residual_dbfs: dbfs(nullTest.rms),
        correlation: nullTest.correlation,
        length_mismatch: nullTest.length_mismatch,
      },
      control,
      resolution,
    },
    limitation: 'The audio is a deterministic rendering of the claim set, not a recording: silence in the null test establishes that the replayed claims are the destination claims, and an audible control establishes that the dropped operation mattered. A silent control is reported as removable only when dropping the operation still reproduces the destination claims; if the destination changed and the rendering did not, the entry is marked as a collision and the resolution report says how crowded the voice space was. Neither establishes that no shorter operation set exists.',
  };
}

// The same measurement over two commits, read by the tree reader the evidence uses.
export async function sonifyCommits(
  cwd: string,
  from: string,
  to: string,
  outDir: string,
  options: { controlLimit?: number } = {},
): Promise<SonifiedTransition> {
  const { a, b, renderB, segmentation } = await readCommits(cwd, from, to);
  const result = await sonify(a, b, outDir, { ...options, domain: 'code', unit: 'block', renderAgainst: renderB });
  return { ...result, segmentation };
}
