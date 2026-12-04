// Types for the vendored diffops engine. The implementation is plain JavaScript with no
// dependencies; this file exists so `tsc --strict` can type-check the one caller without
// turning allowJs on for the whole tree.

export type Claim = {
  id?: string;
  source: string;
  start: number;
  end: number;
  kind: string | null;
  hash: string | null;
  path: string[];
};

export type SnapshotSource = {
  id: string;
  name?: string | null;
  unit?: string;
  bytes?: number;
  digest?: string;
};

export type Snapshot = {
  schema: string;
  id: string;
  at: string | null;
  domain: string;
  unit: string;
  sources: SnapshotSource[];
  claims: Claim[];
  digest: string;
};

export type Step = {
  step: string;
  name: string;
  source: string | null;
  start: number | null;
  end: number | null;
  depth: number;
  within: string;
  from: Claim | null;
  to: Claim | null;
  ordinal?: number;
};

export type DiffResult = {
  schema: string;
  exact: boolean;
  unit: string | null;
  counts: Record<string, number | null>;
  summary: Record<string, number>;
  residual: {
    exact: boolean;
    zero: boolean;
    unaccounted: number;
    claims: { name: string; span: [number, number]; kind: string | null }[];
    approximate: boolean;
    truncated: boolean;
  };
  containers: {
    path: string;
    depth: number;
    added: number;
    removed: number;
    changed: number;
    moved: number;
    diverged: boolean;
  }[];
  steps: Step[];
  cut: boolean;
  proof: {
    threshold: number;
    reproduction: {
      reproduced: boolean;
      expected?: string;
      actual?: string;
      applied: number;
      skipped: unknown[];
    };
    irredundance: {
      established: boolean;
      basis: string;
      reason: string | null;
      redundant: { ordinal: number | null; name: string | null }[];
      required: number;
      checked: number;
    };
  };
  vocabulary: { names: string[]; steps: string[]; measures: string[] };
};

type Material = Snapshot | Claim[] | { claims: Claim[]; sources?: SnapshotSource[] };

export function diffops(
  origin: Material,
  destination: Material,
  options?: {
    limit?: number;
    id?: [string, string];
    at?: [string | null, string | null];
    domain?: string;
    unit?: string | null;
    prove?: boolean;
  },
): Promise<DiffResult>;

export function replay(
  origin: Material,
  steps: Step[],
): { claims: Claim[]; applied: number; skipped: unknown[] };

export function reproduces(
  origin: Material,
  destination: Material,
  steps: Step[],
): Promise<{
  reproduced: boolean;
  expected: string;
  actual: string;
  applied: number;
  skipped: unknown[];
}>;
