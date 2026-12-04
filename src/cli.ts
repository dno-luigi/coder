import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { cleanupRun, loadTaskCard, prepareRun, verifyRun } from './index.js';
import { readAttempts } from './attempts.js';
import { readBytes, sonify, sonifyCommits } from './sonify.js';

function option(args: string[], name: string): string {
  const index = args.indexOf(name);
  if (index < 0 || !args[index + 1]) throw new Error(`missing required option ${name}`);
  return args[index + 1];
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'prepare') {
    const card = await loadTaskCard(option(args, '--card'));
    const result = await prepareRun(card, option(args, '--repo'), args.includes('--work-root') ? option(args, '--work-root') : undefined);
    console.log(JSON.stringify(result, null, 2));
  } else if (command === 'verify') {
    const evidence = await verifyRun(option(args, '--run-dir'), option(args, '--evidence-dir'));
    console.log(JSON.stringify(evidence, null, 2));
    if (evidence.status !== 'VERIFIED') process.exitCode = 1;
  } else if (command === 'history') {
    const attempts = await readAttempts(option(args, '--run-dir'));
    if (!attempts.length) {
      console.log('no attempts recorded');
    }
    for (const attempt of attempts) {
      const measured = attempt.transition;
      console.log(`${String(attempt.index).padStart(2)}  ${attempt.status.padEnd(8)}  ${attempt.candidate_commit.slice(0, 10)}  operations ${String(measured.operations).padStart(3)}  replay ${measured.reproduced ? 'yes' : 'no'}  required ${measured.required}/${measured.required + measured.redundant}  ${attempt.ref}`);
      if (attempt.from_previous) {
        console.log(`    from attempt ${attempt.index - 1}: ${attempt.from_previous.operations} operation(s) [${attempt.from_previous.names.join(', ') || 'none'}] replay ${attempt.from_previous.reproduced ? 'yes' : 'no'}`);
      }
      for (const finding of attempt.findings) console.log(`    ! ${finding}`);
    }
  } else if (command === 'sonify') {
    const out = args.includes('--out') ? option(args, '--out') : path.join('sonified');
    const limit = args.includes('--control-limit') ? { controlLimit: Number(option(args, '--control-limit')) } : {};
    // Two ways in, one measurement: a commit pair goes through the tree reader that feeds the
    // evidence, and a file pair through the byte reader.
    let result: Awaited<ReturnType<typeof sonify>>;
    if (args.includes('--repo')) {
      result = await sonifyCommits(option(args, '--repo'), option(args, '--from'), option(args, '--to'), out, limit);
    } else {
      const first = option(args, '--a');
      const second = args.includes('--b') ? option(args, '--b') : first;
      result = await sonify(
        readBytes(path.basename(first), await readFile(first)),
        readBytes(path.basename(second), await readFile(second)),
        out,
        limit,
      );
    }
    console.log(JSON.stringify(result, null, 2));
  } else if (command === 'cleanup') {
    await cleanupRun(option(args, '--run-dir'), { prune: args.includes('--prune') });
  } else {
    throw new Error('usage: npm start -- prepare --card card.json --repo /path/to/repo [--work-root dir] | verify --run-dir dir --evidence-dir dir | history --run-dir dir | sonify --a file [--b file] [--out dir] [--control-limit n] | sonify --repo dir --from rev --to rev [--out dir] [--control-limit n] | cleanup --run-dir dir [--prune]');
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
