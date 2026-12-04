Necessity Is the Mother of Invention

Why This Exists

This project began with a practical problem: the tools available to us were not enough to do the work we needed done.

We needed a coding agent that could do more than generate code. It had to understand the task, respect its boundaries, make changes in a real working environment, and prove that those changes worked.

We needed independent verification, not an agent congratulating itself for passing tests it had just written. We needed evidence tied to the exact source tree, not confident claims tied to an uncertain version of the code. And we needed the operator—not the model—to retain authority over consequential decisions.

The existing tools offered pieces of this capability. But the pieces did not automatically make a reliable system.

So we started designing one.

The Necessity

The problem was not a shortage of intelligence or code generation.

It was a shortage of trustworthy execution.

An agent could inspect a repository, propose a correction, and report success. But who independently checked the result? Did the verifier examine the same commit? Were the tests actually executed? Could the agent silently expand its assignment? Could a model authorize its own changes?

These are not theoretical concerns. They are failure points in real development workflows.

We learned that agreement between agents is not independent corroboration. A successful build is not proof that the requested experiment was valid. A passing test suite does not establish that the implementation respected its specification.

The system needed structural safeguards, not better assurances.

The Invention

The answer is an independently governed, multi-role coding architecture.

Four responsibilities form its foundation:

- Supervisor — interprets the assignment, establishes scope, coordinates work, and tracks evidence.
- Implementer — inspects the source, proposes changes, and executes authorized modifications.
- Verifier — independently checks the resulting source tree and runs the required tests.
- Operator — retains authority over approval, commits, merges, deployments, and policy decisions.

These are separate responsibilities, not merely four personalities assigned to the same conversation.

The architecture is designed so that the agent responsible for making a change cannot be the sole authority certifying that change.

The Governing Principle

Source is the record. Execution is reality. Evidence establishes what happened. The operator retains authority.

Every meaningful change should be attributable to a specific source state. Every verification result should identify the exact tree against which it was produced. Every uncertainty should remain visible rather than being converted into an unsupported conclusion.

The system should be able to explain:

- What was requested.
- What was authorized.
- What source state was inspected.
- What changed.
- What was independently executed.
- What the execution established.
- What remains unknown.
- Who authorized the next consequential action.

This is how we make agent behavior inspectable and reproducible.

Why Build Our Own?

Because dependency on a tool is not the same as control over a system.

Model providers, execution engines, APIs, and agent frameworks can change. Their capabilities are useful, but the architecture governing their use should remain ours.

The system should be able to substitute models, providers, tools, and execution environments without surrendering its fundamental rules.

We are not trying to build another chatbot with access to a terminal.

We are building an environment in which specialized AI capabilities can perform real work while remaining bounded by explicit authorization, independent measurement, and verifiable evidence.

The Larger Idea

Necessity may be the mother of invention, but invention alone is not enough.

A useful invention must survive contact with reality. It must expose its own limitations, preserve the evidence of its actions, and remain correctable by people who were not involved in producing the result.

That is the standard this project is working toward.

We did not set out to build an agent because agents were fashionable. We set out to build one because the work demanded a system we could actually trust—and the system did not yet exist in the form we needed.

So we are building it.


# Isolated verifier MVP

A small TypeScript harness to prove workspace separation and verification provenance with exactly one implementer worktree and one independently created verifier worktree. No model/provider integration is included. This is **not a security sandbox**; do not run hostile repository code or expose credentials.

## Requirements

- Node.js 20+
- Git

Install dependencies with `npm install`; run `npm test` and `npm run build`.

## Run the proof

Task cards are JSON for this MVP. Copy the shape below into `task-card.json`, replacing the base commit and scope with values for your repository:

```json
{
  "schema_version": 1,
  "task_id": "small-doc-change",
  "authorization": {
    "requested_by": "operator-name",
    "approved_at": "2026-01-15T12:00:00Z",
    "scope": "Update one documentation file"
  },
  "repository": { "base_commit": "<full-base-commit-sha>" },
  "implementation": {
    "instructions": "Make the authorized documentation change",
    "allowed_paths": ["docs/"],
    "prohibited_actions": ["commit to a durable branch", "merge or deploy"]
  },
  "verification": {
    "commands": [["node", "--version"]],
    "timeout_seconds": 60,
    "acceptance_criteria": ["The prescribed command exits successfully"],
    "required_checks": { "candidate_unchanged": true, "verifier_worktree_clean": true }
  },
  "operator_gate": { "require_approval_before_durable_action": true }
}
```

Prepare exactly one implementer worktree at the pinned base:

```sh
npm start -- prepare --card task-card.json --repo /path/to/repository --work-root /tmp/coder-work
```

The command prints `runDir` and `implementationPath`. Make the authorized changes in `implementationPath` only. Then independently pin and verify the resulting candidate:

```sh
npm start -- verify --run-dir /tmp/coder-work/<run-id> --evidence-dir /path/to/evidence
```

The harness stages the implementer changes, rejects paths outside `allowed_paths`, creates an immutable candidate commit object, then creates a **new detached verifier worktree** at that exact commit. Commands are argument arrays (no shell), run in the verifier directory with a timeout, minimal inherited environment, and bounded output. Evidence is written once to `<evidence-dir>/<run-id>.json`; failed commands yield `REJECTED` and exit code 1. The implementer worktree is retained for operator review until explicitly cleaned up:

```sh
npm start -- cleanup --run-dir /tmp/coder-work/<run-id> [--prune]
```

The verifier worktree is removed after verification, including on failure. Evidence contains candidate/base IDs, changed paths, patch digest, worktree identities and cleanliness checks, command argv, timestamps, stdout/stderr, exit codes, and environment versions. Existing evidence files are never overwritten.

## The transition

Alongside the patch digest the evidence records the transition: the operations between the base and the candidate, whether that operation set replays into the candidate, and whether any single operation can be removed and still reproduce it. The derivation runs on the vendored, dependency-free `diffops` engine in `vendor/diffops/`; `src/reader.ts` turns the two git trees into claims and `src/transition.ts` accounts them.

A task card may state the transition it asks for:

```json
"intent": { "modifies": ["docs/"], "require_intent_match": false }
```

Operations on paths outside that statement are recorded as `unaccounted`; declared paths with no operation are `unmet`. They reject the run only when `require_intent_match` is true. What the proofs establish is that the operations replay and that none is removable — not that no shorter sequence exists, which every evidence record states in its `limitation` field.

## Sonifying a transition

`sonify` renders two states as audio takes and measures the transition between them in the signal domain. It accepts any two files, not only a task card's before and after:

```sh
npm start -- sonify --a before.bin --b after.bin --out sonified [--control-limit n]
```

- `--a` and `--b` are the two inputs. With `--b` omitted the file is compared with itself, which yields no operations and an exactly silent residual.
- `--out` defaults to `sonified/`.
- `--control-limit` caps how many operations the control check replays. The default is 8; `0` checks none and a number at least as large as the operation count checks the whole transition.

A pair of commits is read with the same hunk-level tree reader that produces the transition evidence, so the take and the recorded operation set are made of the same claims:

```sh
npm start -- sonify --repo . --from <base-rev> --to <candidate-rev> --out sonified
```

Both sides then carry every path in the union of the two trees, as the evidence does, and `input.a.name` / `input.b.name` are the revisions rather than file names.

For a commit pair the two sides are not read the same way, on purpose. The operations and the proof come from the reader's claims, but the destination take is rendered from the bytes of the destination tree, fetched per file with `git show <rev>:<path>` and sliced at the spans the reader reported. A silent null test therefore says something the claim-domain proof cannot say on its own: those spans really are byte ranges into the files they claim to describe. The `segmentation` field reports what that check found.

The command writes five 8 kHz, 16-bit mono WAVs and prints one JSON record:

| take | contents |
| --- | --- |
| `take-a.wav` | the claims of `--a`, one voice each, in canonical order |
| `take-b.wav` | the claims of `--b` |
| `take-replayed.wav` | the claims rebuilt by replaying the operations onto `--a` |
| `residual.wav` | `take-replayed` minus `take-b`, sample for sample |
| `diff.wav` | one voice per operation |

A claim's voice is deterministic and stateless: the digest picks one of 36 chromatic pitches, one of 8 timbres (partial recipes) and one of 65,536 phases, and the span picks the length. The claim's position is folded into the phase, so a relocation — same bytes, new span — is audible instead of being played where the block used to sit. That is 18,874,368 voices before length is counted. Nothing is sampled from a clock or a random source, so the same claims render to the same samples on any machine, and two identical claim sets subtract to exact digital silence.

### Fields

- `input.a` / `input.b`: file name, byte count, claim count, whole-file digest.
- `operations`: operation `count`, `summary` by kind, the distinct operation `names`, and `truncated` when the engine capped its step list.
- `proof`: `reproduced` (the operations replay into the destination), plus `required`, `checked` and `redundant` from the engine's own irredundance pass.
- `trnv`: the transport: `sample_rate`, the `seconds` of the `--a` take, and the five take paths.
- `pulse.a` / `pulse.b`: `rms` and `peak` of each take.
- `pulse.null_test`: `exact` (identical samples and length), `residual_rms`, `residual_peak`, `residual_dbfs` (−240 for digital silence), `correlation`, `length_mismatch`.
- `pulse.control`: the irredundance check played by ear. It replays the transition once per operation with that operation removed and renders the result, so a dropped step that mattered leaves a residual. `cap` is the limit in force, `checked` and `total` say how much of the transition was covered, `complete` is `checked === total`, and `note` states the coverage in words — a capped check is reported, never implied by the length of `entries`. Each entry is `{ ordinal, name, residual_rms, audible, removable, collision }`. `pulse.control.audible`, `removable` and `collisions` count the three verdicts across the checked entries:
  - `audible`: the residual is non-zero, so the dropped operation changed the rendering.
  - `removable`: the residual is silent and dropping the operation still reproduces the destination, so the step really can be removed.
  - `collision`: the residual is silent but the destination changed, so the rendering could not resolve that step. Silence here is a limit of the transport, not a finding about the operation.
- `pulse.resolution`: how crowded the voice space was. `voices` is its size, `distinct` the number used, `claims` how many were considered, and `collisions` how many claims share a voice with a claim of a different digest. `note` says in words whether every claim had its own voice; when `collisions` is non-zero, a silent control entry may be a collision rather than a removable step.
- `segmentation`: present for a commit pair. `destination` is how the take was read (`git show`), `files` and `claims` count what was read, and `span_outside_file`, `tiling_gap` and `hash_disagreement` list every claim whose span does not line up with the tree — a span past the end of its file, a hole or overlap in the file's tiling, or a slice whose digest differs from the claim's. `note` says in words whether every claim was a byte-exact slice.
- `limitation`: what the measurement does not establish, in the same voice as the evidence records.

Read the two proofs together. A silent `pulse.null_test` establishes that the replayed claims are the destination claims; an audible control entry establishes that the dropped operation mattered. Neither establishes that no shorter operation set exists, and neither is a measurement of the input's audio content — the sound is a deterministic rendering of the claim set, not a recording.

### Sweeping the history

`npm run sweep` runs that check over every parent-child commit pair reachable from every ref, not only the pair you named:

```sh
npm run sweep [-- --repo /path/to/repo]
```

Every parent of every commit is a pair, so a merge contributes one transition per parent, and a commit with no parent is counted as a root rather than skipped. Each pair goes through the commit reader with the destination take rendered from `git show`, exactly as `sonify --repo` does, with the control check off (`--control-limit 0`) because a sweep asks whether the spans line up, not which single operation matters. One line is printed per pair — operations, residual in dBFS, claims, and whether it was silent — followed by every `span_outside_file`, `tiling_gap` and `hash_disagreement` entry, and the script exits non-zero if any pair fails to reproduce, is not exactly silent, or reports a segmentation disagreement.

The sweep only sees the history the clone has. In a shallow clone it says so on its first lines; run `git fetch --unshallow` first, and a clone with no pairs at all is an error rather than a pass.

## Attempts, refs and history

Every verification pins its candidate as `refs/verifier/<run-id>/attempt-<n>` **before** running any command, so a rejected candidate stays readable instead of becoming unreachable at the next `git gc`. The pin points at the immutable candidate commit, never at a branch.

- Attempt 1 writes `<evidence-dir>/<run-id>.json`; later attempts write `<evidence-dir>/<run-id>.attempt-<n>.json`, and each records what changed since the attempt before it.
- A summary of each attempt is written once to `<run-dir>/attempts/attempt-<n>.json`.
- `npm start -- history --run-dir <run-dir>` prints the chain: attempt index, status, short candidate, operation count, replay verdict, required operations, and each attempt's findings.
- `cleanup` keeps the refs. `cleanup --prune` deletes **every** ref under `refs/verifier/<run-id>/`, including one left by a verification that pinned a candidate and died before writing its attempt record.
- Pruning removes the only name pointing at those candidate commits; Git's normal maintenance may then collect them. Prune once review is finished.
- `history` reads the run directory, so run it before cleanup. Afterwards the chain is still recoverable from the evidence files, which carry `attempt.index` and `attempt.previous_candidate`.

## Scope and security notes

- `allowed_paths` entries are exact paths or directory prefixes ending in `/`; glob syntax is not implemented.
- Git worktrees have distinct filesystems paths but share the repository object database and run under the same OS identity. This proves workspace separation/provenance only—not containment against malicious tests.
- Verification commands receive only a small environment allowlist, but filesystem access remains that of the invoking user. Do not rely on this as credential isolation; use a container or VM with restricted mounts, network, secrets, and resources before evaluating untrusted code.
- Verification evidence is append-only by run ID, but the filesystem is not tamper-proof against the local operator or process owner. Store/export records to a separately controlled system if stronger audit guarantees are required.
- No command commits to a durable branch, merges, deploys, or treats implementer-reported test results as evidence.
