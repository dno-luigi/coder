import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Attempts: every candidate a run has produced, pinned and kept.
//
// verifyRun already builds an immutable candidate commit and then removes the worktrees. The
// commit survives in the object database, but nothing points at it, so it is one `git gc`
// away from being unreachable and un-inspectable. An attempt ref is the difference between a
// rejected candidate that a reviewer can still read and one that quietly ceased to exist.
//
// The record is a summary for `history`, not a second copy of the evidence: the evidence file
// stays the authoritative measurement, and this says which measurement to read.

export type AttemptTransition = {
  operations: number;
  names: string[];
  reproduced: boolean;
  required: number;
  redundant: number;
  truncated: boolean;
};

export type AttemptRecord = {
  schema_version: 1;
  run_id: string;
  index: number;
  candidate_commit: string;
  candidate_tree: string;
  created_at: string;
  status: 'VERIFIED' | 'REJECTED';
  findings: string[];
  ref: string;
  transition: AttemptTransition;
  from_previous: {
    candidate: string | null;
    operations: number;
    names: string[];
    reproduced: boolean;
  } | null;
};

const ATTEMPTS = 'attempts';

// One namespace per run, under a prefix nothing else writes. Refs are cheap and never pushed
// by this tool; they exist so a rejected candidate stays readable until the operator prunes.
export function attemptRef(runId: string, index: number): string {
  return `refs/verifier/${runId}/attempt-${index}`;
}

export function attemptPath(runDir: string, index: number): string {
  return path.join(runDir, ATTEMPTS, `attempt-${index}.json`);
}

export async function readAttempts(runDir: string): Promise<AttemptRecord[]> {
  let names: string[];
  try {
    names = await readdir(path.join(runDir, ATTEMPTS));
  } catch {
    return [];
  }
  const attempts: AttemptRecord[] = [];
  for (const name of names.sort()) {
    const match = /^attempt-(\d+)\.json$/.exec(name);
    if (!match) continue;
    const record = JSON.parse(await readFile(path.join(runDir, ATTEMPTS, name), 'utf8')) as AttemptRecord;
    if (record.schema_version !== 1) throw new Error(`unsupported attempt record version in ${name}`);
    attempts.push(record);
  }
  return attempts.sort((a, b) => a.index - b.index);
}

// Allocated by counting what is on disk rather than by taking a lock: one operator drives one
// run, and a concurrent verify on the same run would be a governance question, not a race to
// paper over. The `wx` write below is what makes a genuine collision fail loudly.
export async function nextAttemptIndex(runDir: string): Promise<number> {
  const attempts = await readAttempts(runDir);
  return attempts.length ? attempts[attempts.length - 1].index + 1 : 1;
}

export async function writeAttempt(runDir: string, record: AttemptRecord): Promise<void> {
  await mkdir(path.join(runDir, ATTEMPTS), { recursive: true });
  await writeFile(attemptPath(runDir, record.index), `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
}
