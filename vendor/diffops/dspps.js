// dspps — dsp applied to ops. The measurement contract. §8.3, §16.4.
//
// A derived sequence is a claim like any other, and the only thing that can establish it is
// execution: apply the steps to the origin, compare the result with the destination. Equal
// means the operations reproduce it. Not equal means the derivation is incomplete, and the
// result says so instead of ranking the steps.
//
// Two measurements, deliberately separate:
//
//   reproduction — the steps, applied, arrive at T1. §16.6
//   irredundance — no operation step can be removed and still arrive. §9.5
//
// The threshold is zero: a residual above it is a copy that is not exact. §8.1.
//
// Pure by contract: no clock, no randomness, no network, no ambient state. The snapshot and
// the steps are the whole input, so the same pair replays identically anywhere.
//
// A step addresses its claim by evidence, never by handle. Handles are per-snapshot, so two
// snapshots number the same claim differently; evidence is what replay has to match, and
// exact duplicates are interchangeable, so removing the first of two identical claims is the
// same operation as removing the second.

import { fingerprint, evidence } from './canon.js';

const key = (claim) => JSON.stringify(evidence(claim));

const index = (claims, from) => claims.findIndex((claim) => key(claim) === key(from));

// Every field taken from `to`, because a swap replaces the claim rather than editing one
// property of it. That is what lets stalecrrvr replay as swap, as §9.2 states, without a
// sixth verb to move a claim between containers. The handle stays with the instance.
const replaced = (claim, to) => ({ id: claim.id, ...evidence(to) });

export function replay(t0, steps) {
  let claims = [...(t0.claims ?? [])];
  const applied = [];
  const skipped = [];

  for (const at of steps ?? []) {
    const { from, to } = at;

    if (at.step === 'keep') {
      applied.push(at.ordinal ?? applied.length + 1);
      continue;
    }

    if (at.step === 'add') {
      if (!to) {
        skipped.push({ ordinal: at.ordinal ?? null, reason: 'no_destination_claim' });
        continue;
      }
      claims.push({ id: `${to.source}#${claims.length}`, ...evidence(to) });
      applied.push(at.ordinal ?? applied.length + 1);
      continue;
    }

    if (at.step === 'drop') {
      const at0 = index(claims, from);
      if (at0 === -1) {
        skipped.push({ ordinal: at.ordinal ?? null, reason: 'claim_not_present' });
        continue;
      }
      claims = [...claims.slice(0, at0), ...claims.slice(at0 + 1)];
      applied.push(at.ordinal ?? applied.length + 1);
      continue;
    }

    if (at.step === 'swap' || at.step === 'relocate') {
      const at0 = index(claims, from);
      if (at0 === -1 || !to) {
        skipped.push({ ordinal: at.ordinal ?? null, reason: at0 === -1 ? 'claim_not_present' : 'no_destination_claim' });
        continue;
      }
      claims[at0] = replaced(claims[at0], to);
      applied.push(at.ordinal ?? applied.length + 1);
      continue;
    }

    skipped.push({ ordinal: at.ordinal ?? null, reason: `unknown_step:${at.step}` });
  }

  return { claims, applied: applied.length, skipped };
}

export async function reproduces(t0, t1, steps) {
  const replayed = replay(t0, steps);
  const expected = t1.digest ?? (await fingerprint(t1.claims ?? []));
  const actual = await fingerprint(replayed.claims);

  return {
    reproduced: actual === expected,
    expected,
    actual,
    applied: replayed.applied,
    skipped: replayed.skipped,
  };
}

// A step whose absence still reproduces the destination is redundant. A derivation that
// reports eight steps when seven arrive is wrong about the transition, not merely verbose.
//
// The basis is stated because it is not the whole sequence: keep steps change nothing, so by
// construction none of them can be required. §9.2 emits them; §9.5 would make every such
// sequence fail. Which section governs was put to the operator and ruled: emit per §9.2,
// measure over the operations. The basis travels in the result so nothing is implied.
export async function irredundance(t0, t1, steps) {
  const list = steps ?? [];
  const operations = list.filter((at) => at.step !== 'keep');

  const base = await reproduces(t0, t1, list);
  if (!base.reproduced) {
    return {
      established: false,
      basis: 'operation steps',
      reason: 'the sequence does not reproduce the destination, so redundancy cannot be judged',
      redundant: [],
      required: [],
      checked: 0,
    };
  }

  const redundant = [];
  const kept = list.filter((at) => at.step === 'keep');

  for (let i = 0; i < operations.length; i += 1) {
    const without = [...operations.slice(0, i), ...operations.slice(i + 1)];
    const test = await reproduces(t0, t1, [...kept, ...without]);
    if (test.reproduced) redundant.push({ ordinal: operations[i].ordinal ?? null, name: operations[i].name ?? null });
  }

  return {
    established: true,
    basis: 'operation steps',
    note: 'keep steps carry no change and cannot be required by reproduction',
    reason: null,
    redundant,
    required: operations.length - redundant.length,
    checked: operations.length,
  };
}

// Everything the contract measures, in one object, with the threshold stated rather than
// implied.
export async function measured(t0, t1, steps) {
  return {
    threshold: 0,
    reproduction: await reproduces(t0, t1, steps),
    irredundance: await irredundance(t0, t1, steps),
  };
}
