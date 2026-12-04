import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);

// The code reader: two git trees become claims.
//
// This is the domain seam the diffops core leaves open. The core knows claims, spans and
// digests; it does not know what a file is, does not read a tree, and supplies no reader.
// This file supplies that reader and nothing else — no diffing, no pairing, no judgement
// about which change is worth making.
//
// A claim is a contiguous block of a file, digested over exactly those bytes. Blocks are cut
// at the boundaries git's own line diff reports, so a changed region is one claim and the
// unchanged regions on either side of it are claims too. That is what lets a move be named a
// move: the block keeps its digest and changes only where it sits.
//
// The container is the path. Both trees' paths are in the source list, with an empty digest
// for a path that is absent on that side, so a deleted file is a claim that left a container
// that still exists — a drop, not drift. Reading only the origin's paths made every deletion
// look like silent drift in the prototype; this is the fix, and it is why sources are the
// union rather than the origin.

export type Claim = {
  source: string;
  start: number;
  end: number;
  kind: string;
  hash: string;
  path: string[];
};

export type SnapshotSource = {
  id: string;
  name: string;
  unit: string;
  bytes: number;
  digest: string;
};

export type TreeSnapshot = { claims: Claim[]; sources: SnapshotSource[] };

export type TreePair = {
  origin: TreeSnapshot;
  destination: TreeSnapshot;
  paths: string[];
  changed: string[];
};

const MAX_GIT_BYTES = 128 * 1024 * 1024;

export function digestContent(value: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

async function gitRaw(cwd: string, args: string[]): Promise<Buffer> {
  const result = (await execFile('git', args, {
    cwd,
    encoding: 'buffer',
    maxBuffer: MAX_GIT_BYTES,
  })) as unknown as { stdout: Buffer };
  return Buffer.from(result.stdout);
}

async function gitText(cwd: string, args: string[]): Promise<string> {
  return (await gitRaw(cwd, args)).toString('utf8');
}

// A path that does not exist in a revision is an absent object, not a failed command: the
// caller asked for a tree that legitimately does not contain it.
async function objectAt(cwd: string, rev: string, file: string): Promise<Buffer | null> {
  try {
    return await gitRaw(cwd, ['show', `${rev}:${file}`]);
  } catch {
    return null;
  }
}

function isBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, 8000).includes(0);
}

function mergeRanges(list: [number, number][]): [number, number][] {
  const merged: [number, number][] = [];
  for (const range of [...list].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  return merged;
}

// @@ -a,b +c,d @@ with -U0: the lines the hunk covers on each side, as zero-based half-open
// ranges. A side with a zero count covers nothing, which is what a pure insertion or a pure
// deletion looks like.
export function hunkRanges(diff: string): { origin: [number, number][]; destination: [number, number][] } {
  const origin: [number, number][] = [];
  const destination: [number, number][] = [];
  for (const line of diff.split('\n')) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) continue;
    const a = Number(match[1]);
    const b = match[2] === undefined ? 1 : Number(match[2]);
    const c = Number(match[3]);
    const d = match[4] === undefined ? 1 : Number(match[4]);
    if (b > 0) origin.push([a - 1, a - 1 + b]);
    if (d > 0) destination.push([c - 1, c - 1 + d]);
  }
  return { origin: mergeRanges(origin), destination: mergeRanges(destination) };
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n' && i + 1 < text.length) starts.push(i + 1);
  }
  return starts;
}

// The complement of the changed lines, in characters: whole-file blocks when nothing changed,
// alternating unchanged/changed blocks when something did.
export function blockRanges(text: string, changed: [number, number][]): [number, number][] {
  if (!text) return [];
  const starts = lineStarts(text);
  const total = starts.length;
  const toChars = (range: [number, number]): [number, number] => [
    starts[Math.min(range[0], total - 1)],
    range[1] >= total ? text.length : starts[range[1]],
  ];

  const out: [number, number][] = [];
  let cursor = 0;
  for (const [rawStart, rawEnd] of changed) {
    const start = Math.max(0, Math.min(rawStart, total));
    const end = Math.max(start, Math.min(rawEnd, total));
    if (start > cursor) out.push(toChars([cursor, start]));
    if (end > start) out.push(toChars([start, end]));
    cursor = Math.max(cursor, end);
  }
  if (cursor < total) out.push(toChars([cursor, total]));
  return out;
}

function addClaims(list: Claim[], source: string, bytes: Buffer | null, changed: [number, number][]): void {
  if (!bytes || bytes.length === 0) return;
  const binary = isBinary(bytes);
  const text = binary ? '' : bytes.toString('utf8');
  const ranges: [number, number][] = binary || changed.length === 0
    ? [[0, bytes.length]]
    : blockRanges(text, changed).filter(([start, end]) => end > start);

  for (const [start, end] of ranges) {
    const slice = binary ? bytes.subarray(start, end) : Buffer.from(text.slice(start, end), 'utf8');
    list.push({ source, start, end, kind: 'block', hash: digestContent(slice), path: [] });
  }
}

async function treePaths(cwd: string, rev: string): Promise<string[]> {
  const raw = await gitText(cwd, ['ls-tree', '-r', '--name-only', '-z', rev]);
  return raw.split('\0').filter(Boolean);
}

// Renames are read as a deletion plus an addition here on purpose: the claim keeps its
// digest, and the pair is what turns that into one relocation rather than two unrelated
// operations. Letting git pair the rename would hide the evidence we are trying to keep.
export async function readTreePair(cwd: string, baseRev: string, candidateRev: string): Promise<TreePair> {
  const basePaths = await treePaths(cwd, baseRev);
  const candidatePaths = await treePaths(cwd, candidateRev);
  const paths = [...new Set([...basePaths, ...candidatePaths])].sort();
  const changed = (await gitText(cwd, ['diff', '--name-only', '-z', '--no-renames', baseRev, candidateRev]))
    .split('\0')
    .filter(Boolean);
  const changedSet = new Set(changed);

  const origin: TreeSnapshot = { claims: [], sources: [] };
  const destination: TreeSnapshot = { claims: [], sources: [] };

  for (const file of paths) {
    const source = `path:${file}`;
    const baseBytes = basePaths.includes(file) ? await objectAt(cwd, baseRev, file) : null;
    const candidateBytes = candidatePaths.includes(file) ? await objectAt(cwd, candidateRev, file) : null;

    origin.sources.push({ id: source, name: file, unit: 'block', bytes: baseBytes?.length ?? 0, digest: digestContent(baseBytes ?? '') });
    destination.sources.push({ id: source, name: file, unit: 'block', bytes: candidateBytes?.length ?? 0, digest: digestContent(candidateBytes ?? '') });

    const split = changedSet.has(file)
      && baseBytes !== null && candidateBytes !== null
      && !isBinary(baseBytes) && !isBinary(candidateBytes)
      ? hunkRanges(await gitText(cwd, ['diff', '--no-color', '--no-ext-diff', '-U0', '--no-renames', baseRev, candidateRev, '--', file]))
      : { origin: [], destination: [] };

    addClaims(origin.claims, source, baseBytes, split.origin);
    addClaims(destination.claims, source, candidateBytes, split.destination);
  }

  return { origin, destination, paths, changed };
}
