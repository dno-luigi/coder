import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, test } from 'node:test';
import { createHash } from 'node:crypto';
import { diffops, reproduces } from '../vendor/diffops/diffops.js';
import { cleanupRun, prepareRun, type TaskCard, verifyRun } from './index.js';
import { transition, transitionInputs } from './transition.js';
import { readAttempts } from './attempts.js';
import { readBytes, readCommits, render, sonify, sonifyCommits, voiceOf, VOICE_SPACE } from './sonify.js';
import { digestContent } from './reader.js';

const execFile = promisify(execFileCallback);
const temporary: string[] = [];
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'isolated-verifier-test-'));
  temporary.push(root);
  const repo = path.join(root, 'repo');
  await (await import('node:fs/promises')).mkdir(repo);
  const git = (args: string[]) => execFile('git', args, { cwd: repo });
  await git(['init', '-q']);
  await git(['config', 'user.name', 'Test']);
  await git(['config', 'user.email', 'test@example.invalid']);
  await writeFile(path.join(repo, 'first.txt'), 'base\n');
  await git(['add', '.']);
  await git(['commit', '-qm', 'base']);
  const { stdout } = await git(['rev-parse', 'HEAD']);
  const card: TaskCard = {
    schema_version: 1, task_id: `test-${Date.now()}`,
    authorization: { requested_by: 'operator-test', approved_at: new Date().toISOString(), scope: 'Change fixture file only' },
    repository: { base_commit: stdout.trim() },
    implementation: { instructions: 'Update first.txt', allowed_paths: ['first.txt'] },
    verification: { commands: [[process.execPath, '-e', 'process.stdout.write(require("node:fs").readFileSync("first.txt", "utf8"))']], timeout_seconds: 10, acceptance_criteria: ['stdout contains candidate content'] },
  };
  return { root, repo, card };
}

afterEach(async () => { await Promise.all(temporary.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

test('verifier gets a separate clean checkout of the exact candidate; later implementer edits stay out', async () => {
  const { root, repo, card } = await fixture();
  const prepared = await prepareRun(card, repo, path.join(root, 'work'));
  await writeFile(path.join(prepared.implementationPath, 'first.txt'), 'candidate\n');
  const evidence = await verifyRun(prepared.runDir, path.join(root, 'evidence'));
  assert.equal(evidence.status, 'VERIFIED');
  assert.notEqual(evidence.implementer.worktree, evidence.verifier.worktree);
  assert.equal(evidence.verifier.clean_before, true);
  assert.equal(evidence.verifier.clean_after, true);
  assert.equal(evidence.verifier.candidate_unchanged, true);
  assert.equal(evidence.commands[0].stdout, 'candidate\n');
  await writeFile(path.join(prepared.implementationPath, 'first.txt'), 'late implementer mutation\n');
  assert.equal(await readFile(path.join(prepared.implementationPath, 'first.txt'), 'utf8'), 'late implementer mutation\n');
  assert.equal(evidence.commands[0].stdout.includes('late implementer'), false);
  const persisted = JSON.parse(await readFile(path.join(root, 'evidence', `${prepared.runId}.json`), 'utf8'));
  assert.equal(persisted.status, 'VERIFIED');
  await cleanupRun(prepared.runDir);
});

test('failing verifier command is rejected and raw output/exit code are persisted', async () => {
  const { root, repo, card } = await fixture();
  card.verification.commands = [[process.execPath, '-e', 'process.stdout.write("proof-output"); process.stderr.write("proof-error"); process.exit(7)']];
  const prepared = await prepareRun(card, repo, path.join(root, 'work'));
  await writeFile(path.join(prepared.implementationPath, 'first.txt'), 'candidate\n');
  const evidence = await verifyRun(prepared.runDir, path.join(root, 'evidence'));
  assert.equal(evidence.status, 'REJECTED');
  assert.equal(evidence.commands[0].exit_code, 7);
  assert.equal(evidence.commands[0].stdout, 'proof-output');
  assert.equal(evidence.commands[0].stderr, 'proof-error');
  assert.match(evidence.findings[0], /command failed/);
  await cleanupRun(prepared.runDir);
});

test('changes outside the authorized paths are rejected before verifier execution', async () => {
  const { root, repo, card } = await fixture();
  const prepared = await prepareRun(card, repo, path.join(root, 'work'));
  await writeFile(path.join(prepared.implementationPath, 'unauthorized.txt'), 'nope');
  await assert.rejects(verifyRun(prepared.runDir, path.join(root, 'evidence')), /outside task scope/);
  await cleanupRun(prepared.runDir);
});

test('a transition that changes nothing has no operations and still replays', async () => {
  const { root, repo, card } = await fixture();
  const prepared = await prepareRun(card, repo, path.join(root, 'work'));
  await writeFile(path.join(prepared.implementationPath, 'first.txt'), 'base\n');
  const evidence = await verifyRun(prepared.runDir, path.join(root, 'evidence'));
  assert.equal(evidence.status, 'VERIFIED');
  assert.equal(evidence.transition.exact, true);
  assert.equal(evidence.transition.operations.length, 0);
  assert.equal(evidence.transition.proof.reproduction.reproduced, true);
  assert.equal(evidence.transition.proof.irredundance.checked, 0);
  assert.deepEqual(evidence.transition.intent.unaccounted, []);
  await cleanupRun(prepared.runDir);
});

test('a pure move is one relocation, not a drop and an innovation', async () => {
  const { root, repo, card } = await fixture();
  card.implementation.allowed_paths = ['first.txt', 'moved.txt'];
  // The move removes first.txt, so a verifier command that reads it would fail for a reason
  // that has nothing to do with the transition under test.
  card.verification.commands = [[process.execPath, '-e', 'process.stdout.write("ok")']];
  const prepared = await prepareRun(card, repo, path.join(root, 'work'));
  await rm(path.join(prepared.implementationPath, 'first.txt'));
  await writeFile(path.join(prepared.implementationPath, 'moved.txt'), 'base\n');
  const evidence = await verifyRun(prepared.runDir, path.join(root, 'evidence'));
  assert.equal(evidence.status, 'VERIFIED');
  assert.equal(evidence.transition.operations.length, 1);
  const only = evidence.transition.operations[0];
  assert.equal(only?.name, 'relocated');
  assert.equal(only?.path, 'first.txt');
  assert.equal(only?.to_path, 'moved.txt');
  assert.equal(evidence.transition.proof.reproduction.reproduced, true);
  await cleanupRun(prepared.runDir);
});

test('a single edit replays and no operation is removable', async () => {
  const { root, repo, card } = await fixture();
  const prepared = await prepareRun(card, repo, path.join(root, 'work'));
  await writeFile(path.join(prepared.implementationPath, 'first.txt'), 'candidate\n');
  const evidence = await verifyRun(prepared.runDir, path.join(root, 'evidence'));
  const moved = evidence.transition;
  assert.equal(evidence.status, 'VERIFIED');
  assert.equal(moved.proof.reproduction.reproduced, true);
  assert.deepEqual(moved.operations.map(operation => operation.name).sort(), ['justifieddrp', 'justifiednnvtn']);
  assert.equal(moved.proof.irredundance.established, true);
  assert.deepEqual(moved.proof.irredundance.redundant, []);
  assert.equal(moved.proof.irredundance.required, moved.proof.irredundance.checked);
  await cleanupRun(prepared.runDir);
});

test('an operation the card did not state is recorded, and rejects only when the card demands it', async () => {
  const { root, repo, card } = await fixture();
  const evidenceDir = path.join(root, 'evidence');

  card.implementation.allowed_paths = ['first.txt', 'second.txt'];
  const loose = await prepareRun(card, repo, path.join(root, 'work-a'));
  await writeFile(path.join(loose.implementationPath, 'first.txt'), 'candidate\n');
  await writeFile(path.join(loose.implementationPath, 'second.txt'), 'extra\n');
  const unstated = await verifyRun(loose.runDir, evidenceDir);
  assert.equal(unstated.status, 'VERIFIED');
  assert.equal(unstated.transition.intent.declared, false);
  assert.deepEqual(unstated.transition.intent.unaccounted, []);
  await cleanupRun(loose.runDir);

  card.intent = { modifies: ['first.txt'] };
  const declared = await prepareRun(card, repo, path.join(root, 'work-b'));
  await writeFile(path.join(declared.implementationPath, 'first.txt'), 'candidate\n');
  await writeFile(path.join(declared.implementationPath, 'second.txt'), 'extra\n');
  const recorded = await verifyRun(declared.runDir, evidenceDir);
  assert.equal(recorded.status, 'VERIFIED');
  assert.deepEqual(recorded.transition.intent.unaccounted, ['second.txt']);
  await cleanupRun(declared.runDir);

  card.intent = { modifies: ['first.txt'], require_intent_match: true };
  const strict = await prepareRun(card, repo, path.join(root, 'work-c'));
  await writeFile(path.join(strict.implementationPath, 'first.txt'), 'candidate\n');
  await writeFile(path.join(strict.implementationPath, 'second.txt'), 'extra\n');
  const rejected = await verifyRun(strict.runDir, evidenceDir);
  assert.equal(rejected.status, 'REJECTED');
  assert.match(rejected.findings.join(' '), /outside the stated transition: second\.txt/);
  await cleanupRun(strict.runDir);
});

test('a stated change that did not happen is an unmet intent', async () => {
  const { root, repo, card } = await fixture();
  card.intent = { creates: ['missing.txt'], require_intent_match: true };
  const prepared = await prepareRun(card, repo, path.join(root, 'work'));
  const evidence = await verifyRun(prepared.runDir, path.join(root, 'evidence'));
  assert.equal(evidence.status, 'REJECTED');
  assert.deepEqual(evidence.transition.intent.unmet, ['missing.txt']);
  assert.match(evidence.findings.join(' '), /stated transition not achieved/);
  await cleanupRun(prepared.runDir);
});

test('the prover rejects a step set that does not replay', async () => {
  const { repo, card } = await fixture();
  const git = (args: string[]) => execFile('git', args, { cwd: repo });
  await writeFile(path.join(repo, 'first.txt'), 'candidate\n');
  await git(['add', '-A']);
  const { stdout } = await git(['write-tree']);
  const { origin, destination } = await transitionInputs(repo, card.repository.base_commit, stdout.trim());

  const result = await diffops(
    { claims: origin.claims, sources: origin.sources },
    { claims: destination.claims, sources: destination.sources },
  );
  assert.equal(result.proof.reproduction.reproduced, true);

  const tampered = result.steps.map(step => step.name === 'justifiednnvtn' && step.to
    ? { ...step, to: { ...step.to, hash: `sha256:${'0'.repeat(64)}` } }
    : step);
  const replay = await reproduces(
    { claims: origin.claims, sources: origin.sources },
    { claims: destination.claims, sources: destination.sources },
    tampered,
  );
  assert.equal(replay.reproduced, false);
});

test('a second attempt is pinned and compared with the first', async () => {
  const { root, repo, card } = await fixture();
  const git = (args: string[]) => execFile('git', args, { cwd: repo });
  const prepared = await prepareRun(card, repo, path.join(root, 'work'));
  const evidenceDir = path.join(root, 'evidence');

  await writeFile(path.join(prepared.implementationPath, 'first.txt'), 'candidate one\n');
  const first = await verifyRun(prepared.runDir, evidenceDir);
  assert.equal(first.attempt.index, 1);
  assert.equal(first.attempt.previous_candidate, null);
  assert.equal(first.attempt.transition_from_previous, null);
  const pinned = await git(['rev-parse', '--verify', first.attempt.ref]);
  assert.equal(pinned.stdout.trim(), first.repository.candidate_commit);

  await writeFile(path.join(prepared.implementationPath, 'first.txt'), 'candidate two\n');
  const second = await verifyRun(prepared.runDir, evidenceDir);
  assert.equal(second.attempt.index, 2);
  assert.equal(second.attempt.previous_candidate, first.repository.candidate_commit);
  assert.deepEqual(second.attempt.previous_findings, first.findings);
  const fromPrevious = second.attempt.transition_from_previous;
  assert.equal(fromPrevious?.proof.reproduction.reproduced, true);
  assert.ok((fromPrevious?.operations.length ?? 0) > 0);

  const persisted = JSON.parse(await readFile(path.join(evidenceDir, `${prepared.runId}.attempt-2.json`), 'utf8'));
  assert.equal(persisted.attempt.index, 2);

  const chain = await readAttempts(prepared.runDir);
  assert.deepEqual(chain.map(attempt => attempt.index), [1, 2]);
  assert.equal(chain[1]?.from_previous?.candidate, chain[0]?.candidate_commit);
  assert.equal(chain[0]?.status, 'VERIFIED');
  await cleanupRun(prepared.runDir);
});

test('cleanup keeps attempt refs unless pruning is asked for', async () => {
  const { root, repo, card } = await fixture();
  const git = (args: string[]) => execFile('git', args, { cwd: repo });
  const evidenceDir = path.join(root, 'evidence');

  const kept = await prepareRun(card, repo, path.join(root, 'work-keep'));
  await writeFile(path.join(kept.implementationPath, 'first.txt'), 'candidate\n');
  const keptEvidence = await verifyRun(kept.runDir, evidenceDir);
  await cleanupRun(kept.runDir);
  const surviving = await git(['rev-parse', '--verify', keptEvidence.attempt.ref]);
  assert.equal(surviving.stdout.trim(), keptEvidence.repository.candidate_commit);
  await git(['update-ref', '-d', keptEvidence.attempt.ref]);

  const pruned = await prepareRun(card, repo, path.join(root, 'work-prune'));
  await writeFile(path.join(pruned.implementationPath, 'first.txt'), 'candidate\n');
  const prunedEvidence = await verifyRun(pruned.runDir, evidenceDir);
  await cleanupRun(pruned.runDir, { prune: true });
  await assert.rejects(git(['rev-parse', '--verify', prunedEvidence.attempt.ref]));
});

test('prune sweeps refs that no attempt record names', async () => {
  const { root, repo, card } = await fixture();
  const git = (args: string[]) => execFile('git', args, { cwd: repo });
  const prepared = await prepareRun(card, repo, path.join(root, 'work'));
  await writeFile(path.join(prepared.implementationPath, 'first.txt'), 'candidate\n');
  const evidence = await verifyRun(prepared.runDir, path.join(root, 'evidence'));

  // A verification that pinned a candidate and then died before writing its record: the ref
  // exists, no attempt-2.json exists, and pruning by record would leave it behind.
  const orphan = `refs/verifier/${prepared.runId}/attempt-2`;
  await git(['update-ref', orphan, 'HEAD']);

  await cleanupRun(prepared.runDir, { prune: true });
  await assert.rejects(git(['rev-parse', '--verify', orphan]));
  await assert.rejects(git(['rev-parse', '--verify', evidence.attempt.ref]));
});

test('identical inputs sonify to exact silence with no operations', async () => {
  const { root } = await fixture();
  const bytes = Buffer.from('lease\nrent 1200\nlate fee 5%\n');
  const result = await sonify(readBytes('a.txt', bytes), readBytes('b.txt', bytes), path.join(root, 'sonified'));
  assert.equal(result.operations.count, 0);
  assert.equal(result.pulse.null_test.exact, true);
  assert.equal(result.pulse.null_test.residual_dbfs, -240);
  assert.equal(result.pulse.control.total, 0);
  assert.equal(result.pulse.control.checked, 0);
  assert.equal(result.pulse.control.complete, true);
  const residual = await readFile(result.trnv.takes.residual);
  assert.equal(residual.subarray(0, 4).toString(), 'RIFF');
  assert.ok(residual.length > 44);
});

test('one edit is silent in the null test and audible in every control', async () => {
  const { root } = await fixture();
  const a = Buffer.from('lease\nrent 1200\nlate fee 5%\n');
  const b = Buffer.from('lease\nrent 1250\nlate fee 5%\n');
  const result = await sonify(readBytes('a.txt', a), readBytes('b.txt', b), path.join(root, 'sonified'));
  assert.ok(result.operations.count > 0);
  assert.equal(result.proof.reproduced, true);
  assert.equal(result.pulse.null_test.exact, true);
  assert.ok(result.pulse.control.total > 0);
  assert.equal(result.pulse.control.checked, result.pulse.control.total);
  assert.equal(result.pulse.control.complete, true);
  assert.equal(result.pulse.control.audible, result.pulse.control.checked);
  assert.equal(result.pulse.control.removable, 0);
  assert.equal(result.pulse.control.collisions, 0);
});

test('binary input sonifies without being decoded as text', async () => {
  const { root } = await fixture();
  const a = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03, 0x04]);
  const b = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x09, 0x09, 0x09, 0x04]);
  const result = await sonify(readBytes('img.png', a), readBytes('img.png', b), path.join(root, 'sonified'));
  assert.ok(result.input.a.claims >= 1);
  assert.equal(result.pulse.null_test.exact, true);
});

test('the control check reports how much of the transition it covered', async () => {
  const { root } = await fixture();
  const a = Buffer.alloc(1024);
  for (let i = 0; i < a.length; i += 1) a[i] = i % 251;
  // 64 bytes in front of the same content: every block shifts, so the transition is larger
  // than the default control cap and the coverage has to be stated.
  const b = Buffer.concat([Buffer.alloc(64, 200), a]);

  const capped = await sonify(readBytes('a.bin', a), readBytes('b.bin', b), path.join(root, 'capped'));
  assert.ok(capped.pulse.control.total > 8);
  assert.equal(capped.pulse.control.cap, 8);
  assert.equal(capped.pulse.control.checked, 8);
  assert.equal(capped.pulse.control.complete, false);
  assert.match(capped.pulse.control.note, /first 8 of \d+/);
  assert.equal(capped.pulse.control.entries.length, capped.pulse.control.checked);

  const full = await sonify(readBytes('a.bin', a), readBytes('b.bin', b), path.join(root, 'full'), { controlLimit: 400 });
  assert.equal(full.pulse.control.checked, full.pulse.control.total);
  assert.equal(full.pulse.control.complete, true);
  assert.match(full.pulse.control.note, /all \d+ operation/);
  // The wider voice space has to keep up with the transition: every operation is audible and
  // no two claims share a voice, so a silent entry here would mean a removable step.
  assert.equal(full.pulse.control.collisions, 0);
  assert.equal(full.pulse.resolution.collisions, 0);
  assert.equal(full.pulse.control.audible, full.pulse.control.total);
  assert.equal(full.pulse.resolution.voices, VOICE_SPACE);
  assert.ok(full.pulse.resolution.claims >= full.input.a.claims + full.input.b.claims);
  assert.match(full.pulse.resolution.note, /own voice/);
  assert.match(full.pulse.control.note, /changed the rendering/);
});

test('sonify reads a commit pair through the same tree reader as the evidence', async () => {
  const { root, repo, card } = await fixture();
  const git = (args: string[]) => execFile('git', args, { cwd: repo });
  await writeFile(path.join(repo, 'first.txt'), 'base\nline two\n');
  await git(['add', '-A']);
  await git(['commit', '-qm', 'second']);
  const from = card.repository.base_commit;
  const to = (await git(['rev-parse', 'HEAD'])).stdout.trim();

  const expected = await transition(repo, from, to);
  const result = await sonifyCommits(repo, from, to, path.join(root, 'sonified'), { controlLimit: 100 });

  assert.equal(result.input.a.name, from);
  assert.equal(result.input.b.name, to);
  assert.equal(result.operations.count, expected.operations.length);
  assert.deepEqual(result.operations.names, [...new Set(expected.operations.map(operation => operation.name))].sort());
  assert.equal(result.proof.reproduced, expected.proof.reproduction.reproduced);
  assert.equal(result.pulse.null_test.exact, true);
  assert.equal(result.pulse.control.complete, true);
  assert.equal(result.pulse.control.collisions, 0);
  assert.equal(result.pulse.control.audible, result.pulse.control.total);
  assert.deepEqual(result.segmentation?.hash_disagreement, []);
  assert.deepEqual(result.segmentation?.tiling_gap, []);
  assert.deepEqual(result.segmentation?.span_outside_file, []);
});

test('spans are byte offsets, so a non-ASCII file is still byte-exact', async () => {
  const { root, repo, card } = await fixture();
  const git = (args: string[]) => execFile('git', args, { cwd: repo });
  // Six bytes of multi-byte characters in a nine-byte file: character offsets would end the
  // last claim short of the file's own length, and the take read from the tree would say so.
  const content = 'base — dash €\n';
  await writeFile(path.join(repo, 'first.txt'), content);
  await git(['add', '-A']);
  await git(['commit', '-qm', 'unicode']);
  const from = card.repository.base_commit;
  const to = (await git(['rev-parse', 'HEAD'])).stdout.trim();

  const result = await sonifyCommits(repo, from, to, path.join(root, 'sonified'), { controlLimit: 100 });
  assert.equal(result.input.b.bytes, Buffer.byteLength(content));
  assert.deepEqual(result.segmentation?.span_outside_file, []);
  assert.deepEqual(result.segmentation?.tiling_gap, []);
  assert.deepEqual(result.segmentation?.hash_disagreement, []);
  assert.equal(result.pulse.null_test.exact, true);
  assert.equal(result.pulse.null_test.residual_dbfs, -240);
});

test('the destination take comes from the tree, so a changed byte is audible', async () => {
  const { root, repo, card } = await fixture();
  const git = (args: string[]) => execFile('git', args, { cwd: repo });
  await writeFile(path.join(repo, 'first.txt'), 'base\nline two\n');
  await git(['add', '-A']);
  await git(['commit', '-qm', 'second']);
  const from = card.repository.base_commit;
  const to = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  const { a, b, renderB } = await readCommits(repo, from, to);

  // The proof still runs on the reader's claims; only the take is tampered with, standing in
  // for a tree that does not hold the bytes the spans point at. The null test has to notice,
  // which it could not do while the take was rendered from those same claims.
  const tampered = {
    ...renderB,
    claims: renderB.claims.map((claim, index) => index === 0 ? { ...claim, hash: digestContent('not the bytes at that span') } : claim),
  };
  const result = await sonify(a, b, path.join(root, 'sonified'), { domain: 'code', unit: 'block', renderAgainst: tampered });
  assert.equal(result.pulse.null_test.exact, false);
  assert.ok(result.pulse.null_test.residual_rms > 0);
});

test('distinct claims are rendered through distinct voices', async () => {
  // 400 claims is the size of transition that used to squeeze five operations onto pitches
  // another operation already held: fifteen tones could not tell them apart.
  const claims = Array.from({ length: 400 }, (_, index) => ({
    source: 'bytes:subject',
    start: index * 64,
    end: (index + 1) * 64,
    kind: 'bytes',
    hash: digestContent(Buffer.from(`distinct-claim-${index}`)),
    path: [],
  }));
  const voices = new Map(claims.map(claim => [voiceOf(claim).key, claim.hash]));
  assert.equal(claims.length, 400);
  assert.equal(voices.size, claims.length);

  // Distinct voice keys are the intent; distinct samples are the property that matters. Any
  // pair of these subtracts to a non-zero residual, so dropping one for the other is heard.
  const signals = claims.slice(0, 40).map(claim => render([claim]));
  for (let i = 0; i < signals.length; i += 1) {
    for (let j = i + 1; j < signals.length; j += 1) {
      const a = signals[i] ?? new Float64Array();
      const b = signals[j] ?? new Float64Array();
      let difference = 0;
      for (let k = 0; k < Math.max(a.length, b.length); k += 1) {
        difference = Math.max(difference, Math.abs((a[k] ?? 0) - (b[k] ?? 0)));
        if (difference > 0) break;
      }
      assert.ok(difference > 0, `claims ${i} and ${j} render to the same samples`);
    }
  }
});

test('the vendored diffops copy matches its recorded upstream digests', async () => {
  const upstream = JSON.parse(await readFile(new URL('../vendor/diffops/UPSTREAM.json', import.meta.url), 'utf8'));
  for (const [file, record] of Object.entries(upstream.files as Record<string, { sha256: string }>)) {
    const bytes = await readFile(new URL(`../vendor/diffops/${file}`, import.meta.url));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), record.sha256, `${file} does not match its pinned digest`);
  }
});
