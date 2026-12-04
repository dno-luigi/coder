# Task card template (v1)

A task card is the versioned, machine-readable authorization and acceptance contract shared by the harness, implementer, verifier, and operator. The harness must validate required fields before creating any workspace. Keep the card immutable for a run; edits create a new revision and run ID.

```yaml
schema_version: 1
task_id: "<unique-id>"
authorization:
  requested_by: "<operator identity>"
  approved_at: "<RFC3339 timestamp>"
  scope: "<what may be changed>"
repository:
  url: "<repository URL>"
  base_commit: "<full commit SHA>"
implementation:
  instructions: "<bounded change request>"
  allowed_paths:
    - "<path or glob>"
  prohibited_actions:
    - "commit to a durable branch"
    - "merge or deploy"
verification:
  commands:
    - ["npm", "test"]
  timeout_seconds: 300
  acceptance_criteria:
    - "<observable pass condition>"
  required_checks:
    candidate_unchanged: true
    verifier_worktree_clean: true
operator_gate:
  require_approval_before_durable_action: true
intent:
  transition: "<one sentence: the change this card asks for>"
  creates:
    - "<path>"
  modifies:
    - "<path>"
  deletes:
    - "<path>"
  relocates:
    - from: "<path>"
      to: "<path>"
  max_operations: 400
  require_intent_match: false
```

## Field rules

- `task_id` must be unique; `base_commit` must resolve to a full commit object before work begins.
- Authorization is explicit and scoped. A blank `allowed_paths` is not an implicit allow-all; the harness should reject it unless the card intentionally declares a documented repository-wide scope.
- Commands are argument arrays, not shell strings. The harness invokes them without shell interpolation, in the verifier worktree, with a timeout and bounded resource/output policy.
- The verifier must not be allowed to edit the candidate. A nonzero command exit, timeout, candidate identity change, or dirty checkout is a failed verification.
- Task cards do not grant permission to commit, merge, deploy, access secrets, or expand scope. Those require separate operator-controlled authorization.
- Store approval events and evidence separately from the card so approvals cannot be fabricated by an implementer editing its workspace.

## `intent` (optional, additive)

`intent` states the transition the card asks for, so the derived operations can be accounted against it. It is optional: a card without it verifies exactly as before, and the transition is still recorded. `schema_version` stays `1` because cards without `intent` remain valid.

- The verifier reads both trees as claims (a claim is a contiguous block of a file, digested over those bytes), derives the operations between them, replays the operation set into the candidate, and checks that no single operation can be removed. Evidence records the counts, the operations, the residual, both proofs and the accounting under `transition`.
- `creates`, `modifies`, `deletes` and `relocates` are sets of relative paths. An operation on a path outside them is `unaccounted`; a declared path with no operation is `unmet` — the card said the change would happen and the tree says it did not.
- `require_intent_match` decides whether either list rejects the run. It defaults to `false`: unaccounted operations are recorded and visible, but a passing run stays VERIFIED. Set it to `true` only when the card's path list is meant to be exhaustive.
- `max_operations` bounds the work (default 400). Above it the operation set is not proven, and the evidence says so instead of reporting a truncated proof.
- What this establishes: the operations replay into the candidate, and no one of them is removable. What it does not establish: that no shorter sequence exists. The evidence states that limitation in the record itself.

## Example first proof task

Use a deliberately small fixture task: add or change a file under one allowed path, build an immutable candidate, then verify it from a fresh detached worktree. Include a verifier command that writes a sentinel only in its own worktree. Assert the implementer worktree is unchanged by that command, the sentinel is absent from the implementation worktree, and a separate failing command produces a rejected run with captured stdout/stderr/exit code. Do not use this fixture to claim security against malicious repository code.
