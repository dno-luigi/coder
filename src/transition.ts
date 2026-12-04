import { diffops } from '../vendor/diffops/diffops.js';
import { readTreePair, type TreeSnapshot } from './reader.js';

// The transition: what changed, as operations rather than as a patch.
//
// Everything here is measured by the vendored diffops core, not by a second differ. This
// module does three things the core deliberately does not: it supplies the code reader, it
// accounts the derived operations against what the card stated, and it writes the result in
// the shape the evidence record already uses.

export type Intent = {
  transition?: string;
  creates?: string[];
  modifies?: string[];
  deletes?: string[];
  relocates?: { from: string; to: string }[];
  max_operations?: number;
  require_intent_match?: boolean;
};

export type TransitionOperation = {
  ordinal: number;
  step: string;
  name: string;
  path: string | null;
  span: [number, number] | null;
  to_path: string | null;
  to_span: [number, number] | null;
};

export type TransitionEvidence = {
  schema_version: 1;
  exact: boolean;
  claims: { origin: number; destination: number };
  counts: Record<string, number | null>;
  operations: TransitionOperation[];
  residual: { unaccounted: number; approximate: boolean; truncated: boolean };
  proof: {
    reproduction: { reproduced: boolean; applied: number; skipped: number };
    irredundance: {
      established: boolean;
      checked: number;
      required: number;
      redundant: number[];
    };
  };
  intent: {
    declared: boolean;
    matched: number | null;
    unaccounted: string[];
    unmet: string[];
  };
  limitation: string;
};

const DEFAULT_MAX_OPERATIONS = 400;

export function stripSource(source: string | null | undefined): string | null {
  if (!source) return null;
  return source.replace(/^path:/, '');
}

function normalizePath(value: string): string {
  return value.replace(/^\.\//, '');
}

export async function transitionInputs(
  cwd: string,
  baseRev: string,
  candidateRev: string,
): Promise<{ origin: TreeSnapshot; destination: TreeSnapshot }> {
  const { origin, destination } = await readTreePair(cwd, baseRev, candidateRev);
  return { origin, destination };
}

function declaredPathsOf(intent: Intent | undefined): Set<string> | null {
  if (!intent) return null;
  const paths = [
    ...(intent.creates ?? []),
    ...(intent.modifies ?? []),
    ...(intent.deletes ?? []),
    ...(intent.relocates ?? []).flatMap(relocation => [relocation.from, relocation.to]),
  ].map(normalizePath);
  return paths.length === 0 ? null : new Set(paths);
}

export async function transition(
  cwd: string,
  baseRev: string,
  candidateRev: string,
  intent?: Intent,
): Promise<TransitionEvidence> {
  const { origin, destination } = await readTreePair(cwd, baseRev, candidateRev);
  const maxOperations = intent?.max_operations ?? DEFAULT_MAX_OPERATIONS;

  // `limit` bounds both what is recorded and what is proven: the core refuses to prove a
  // truncated sequence rather than establish the wrong steps. That is the cost ceiling.
  const result = await diffops(
    { claims: origin.claims, sources: origin.sources },
    { claims: destination.claims, sources: destination.sources },
    { domain: 'code', unit: 'block', limit: maxOperations },
  );

  const operations: TransitionOperation[] = result.steps
    .filter(step => step.step !== 'keep')
    .map(step => ({
      ordinal: step.ordinal ?? 0,
      step: step.step,
      name: step.name,
      path: stripSource(step.from?.source ?? step.to?.source ?? null),
      span: step.from ? [step.from.start, step.from.end] : null,
      to_path: stripSource(step.to?.source ?? null),
      to_span: step.to ? [step.to.start, step.to.end] : null,
    }));

  // Accounting is against the stated transition, not against the vocabulary: the vocabulary
  // says what kind of operation it is, the card says whether it was asked for.
  const declared = declaredPathsOf(intent);
  const touched = operations.map(operation => operation.path).filter((value): value is string => Boolean(value));
  const unaccounted = declared ? [...new Set(touched.filter(value => !declared.has(value)))] : [];
  const unmet = declared ? [...declared].filter(value => !touched.includes(value)) : [];

  const reproduced = result.proof.reproduction.reproduced;
  const redundant = result.proof.irredundance.redundant.map(entry => entry.ordinal ?? 0);

  const limitation = result.cut
    ? `the operation set exceeded ${maxOperations} operations, so it was not proven: reproduction and irredundance were not established`
    : !reproduced
      ? 'the derived operation set does not replay into the candidate, so the transition is not established'
      : 'the operation set replays into the candidate and no operation is removable; this does not establish that no shorter sequence exists';

  return {
    schema_version: 1,
    exact: result.exact,
    claims: { origin: origin.claims.length, destination: destination.claims.length },
    counts: result.counts,
    operations,
    residual: {
      unaccounted: result.residual.unaccounted,
      approximate: result.residual.approximate,
      truncated: result.cut,
    },
    proof: {
      reproduction: {
        reproduced,
        applied: result.proof.reproduction.applied,
        skipped: result.proof.reproduction.skipped.length,
      },
      irredundance: {
        established: result.proof.irredundance.established,
        checked: result.proof.irredundance.checked,
        required: result.proof.irredundance.required,
        redundant,
      },
    },
    intent: {
      declared: declared !== null,
      matched: declared ? operations.length - unaccounted.length : null,
      unaccounted,
      unmet,
    },
    limitation,
  };
}
