import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { sonifyCommits } from './sonify.js';

const execFile = promisify(execFileCallback);
const MAX_GIT_BYTES = 128 * 1024 * 1024;

// The whole-history sweep: the byte-exactness check from `sonify --repo` run over every
// parent-child commit pair reachable from every ref, not only the pair someone chose.
//
// The unit is the edge, not the commit: a merge commit has one transition per parent, and
// walking only first parents would skip the side branches where a span bug can hide. Roots
// have no state to compare against, so they are counted and reported rather than skipped
// silently.
//
// Each pair goes through the same commit reader the evidence uses, and the destination take
// is rendered from `git show <rev>:<path>` sliced at the reader's spans. A pair counts as a
// disagreement when the residual is not exact silence, when the operations do not replay into
// the destination claims, or when the segmentation report names a span past the end of its
// file, a hole or overlap in a file's tiling, or a slice whose digest differs from the claim.
//
// The control check (dropping each operation in turn) is off: it answers a different question
// and costs a replay and a render per operation.

export type CommitEdge = { from: string; to: string };

export type SweepRow = {
  from: string;
  to: string;
  subject: string;
  operations: number;
  reproduced: boolean;
  residual_dbfs: number;
  exact: boolean;
  correlation: number;
  length_mismatch: boolean;
  files: number;
  claims: number;
  span_outside_file: string[];
  tiling_gap: string[];
  hash_disagreement: string[];
};

export type SweepReport = {
  repo: string;
  commits: number;
  shallow: boolean;
  roots: string[];
  pairs: number;
  silent: number;
  disagreeing: number;
  rows: SweepRow[];
};

async function gitText(cwd: string, args: string[]): Promise<string> {
  const result = (await execFile('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_GIT_BYTES,
  })) as unknown as { stdout: string };
  return result.stdout;
}

// `git rev-list --parents --all` gives one line per commit: the commit, then every parent.
// Every parent becomes an edge, so a merge contributes all of its transitions.
export async function commitEdges(cwd: string): Promise<{
  commits: number;
  roots: string[];
  edges: CommitEdge[];
}> {
  const lines = (await gitText(cwd, ['rev-list', '--parents', '--all'])).split('\n').filter(Boolean);
  const roots: string[] = [];
  const edges: CommitEdge[] = [];

  for (const line of lines) {
    const [child, ...parents] = line.trim().split(/\s+/);
    if (!child) continue;
    if (parents.length === 0) {
      roots.push(child);
      continue;
    }
    for (const parent of parents) edges.push({ from: parent, to: child });
  }

  edges.sort((left, right) => left.to.localeCompare(right.to) || left.from.localeCompare(right.from));
  return { commits: lines.length, roots, edges };
}

type CommitInfo = { subject: string; time: number };

// Committer time, so the report reads in the order the history happened instead of by hash.
async function commitInfo(cwd: string): Promise<Map<string, CommitInfo>> {
  const raw = await gitText(cwd, ['log', '--all', '--format=%H%x09%ct%x09%s']);
  const map = new Map<string, CommitInfo>();
  for (const line of raw.split('\n')) {
    const [sha, time, ...subject] = line.split('\t');
    if (sha) map.set(sha, { time: Number(time) || 0, subject: subject.join('\t') });
  }
  return map;
}

function disagrees(row: SweepRow): boolean {
  return !row.exact
    || !row.reproduced
    || row.span_outside_file.length > 0
    || row.tiling_gap.length > 0
    || row.hash_disagreement.length > 0;
}

export type SweepProgress = (done: number, total: number, row: SweepRow) => void;

export async function sweep(cwd: string, onProgress?: SweepProgress): Promise<SweepReport> {
  const { commits, roots, edges } = await commitEdges(cwd);
  const shallow = (await gitText(cwd, ['rev-parse', '--is-shallow-repository'])).trim() === 'true';
  const infoOf = await commitInfo(cwd);
  const timeOf = (sha: string): number => infoOf.get(sha)?.time ?? 0;
  const ordered = [...edges].sort((left, right) => timeOf(left.to) - timeOf(right.to)
    || left.to.localeCompare(right.to)
    || left.from.localeCompare(right.from));
  const scratch = await mkdtemp(path.join(tmpdir(), 'sweep-'));

  const rows: SweepRow[] = [];
  try {
    for (const [index, edge] of ordered.entries()) {
      const result = await sonifyCommits(cwd, edge.from, edge.to, path.join(scratch, String(index)), { controlLimit: 0 });
      const segmentation = result.segmentation;
      if (!segmentation) throw new Error(`no segmentation report for ${edge.from}..${edge.to}`);

      const row: SweepRow = {
        from: edge.from,
        to: edge.to,
        subject: infoOf.get(edge.to)?.subject ?? '',
        operations: result.operations.count,
        reproduced: result.proof.reproduced,
        residual_dbfs: result.pulse.null_test.residual_dbfs,
        exact: result.pulse.null_test.exact,
        correlation: result.pulse.null_test.correlation,
        length_mismatch: result.pulse.null_test.length_mismatch,
        files: segmentation.files,
        claims: segmentation.claims,
        span_outside_file: segmentation.span_outside_file,
        tiling_gap: segmentation.tiling_gap,
        hash_disagreement: segmentation.hash_disagreement,
      };
      rows.push(row);
      onProgress?.(index + 1, ordered.length, row);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }

  const disagreeing = rows.filter(disagrees).length;
  return {
    repo: cwd,
    commits,
    shallow,
    roots,
    pairs: rows.length,
    silent: rows.length - disagreeing,
    disagreeing,
    rows,
  };
}

function reportLine(row: SweepRow): string {
  const verdict = disagrees(row) ? 'DISAGREEMENT' : 'silent';
  const residual = `${row.residual_dbfs.toFixed(2).padStart(8)} dBFS`;
  return `${row.from.slice(0, 8)}..${row.to.slice(0, 8)}  ops ${String(row.operations).padStart(3)}  ${residual}  claims ${String(row.claims).padStart(4)}  ${verdict.padEnd(12)}  ${row.subject}`;
}

export function formatReport(report: SweepReport): string {
  const lines: string[] = [];
  lines.push(`repo ${report.repo}`);
  lines.push(`${report.commits} commit(s) across all refs: ${report.pairs} parent-child pair(s), ${report.roots.length} root commit(s) with no parent to compare against`);
  if (report.shallow) {
    lines.push('warning: this is a shallow clone, so the sweep only sees the fetched depth');
  }
  lines.push('');
  for (const row of report.rows) {
    lines.push(reportLine(row));
    for (const problem of row.span_outside_file) lines.push(`    ! span past the end of its file: ${problem}`);
    for (const problem of row.tiling_gap) lines.push(`    ! tiling gap or overlap: ${problem}`);
    for (const problem of row.hash_disagreement) lines.push(`    ! slice digest differs from the claim: ${problem}`);
    if (!row.reproduced) lines.push('    ! the operations do not replay into the destination claims');
    if (!row.exact) {
      lines.push(`    ! the null test is not digital silence (correlation ${row.correlation}, length mismatch ${row.length_mismatch})`);
    }
  }
  lines.push('');
  const disagreements = report.rows.filter(disagrees);
  lines.push(disagreements.length === 0
    ? `${report.silent}/${report.pairs} pair(s) silent with no segmentation disagreement`
    : `${report.disagreeing}/${report.pairs} pair(s) disagreeing: ${disagreements.map(row => `${row.from.slice(0, 8)}..${row.to.slice(0, 8)}`).join(', ')}`);
  return lines.join('\n');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const index = args.indexOf('--repo');
  if (index >= 0 && !args[index + 1]) throw new Error('--repo needs a path');
  const repo = path.resolve(index >= 0 ? args[index + 1]! : process.cwd());

  const report = await sweep(repo, (done, total, row) => {
    process.stderr.write(`[${done}/${total}] ${reportLine(row)}\n`);
  });

  if (report.pairs === 0) {
    throw new Error('no parent-child commit pairs found; a shallow clone needs `git fetch --unshallow` before the sweep can check anything');
  }

  console.log(formatReport(report));
  if (report.disagreeing > 0) process.exitCode = 1;
}

// Run only when executed, so the report formatter and the pair walk can be imported.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
