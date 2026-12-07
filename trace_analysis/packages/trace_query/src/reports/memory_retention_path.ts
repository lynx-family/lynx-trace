// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
import { BtsResidualContext, MemoryAnalysisResult, ReferenceOrigin, ResidualFinding } from '../types/memory_analysis';
import { checkPageObjectReview, traceSourceBindings } from './page_object_review';
import { checkBusinessImpactReview } from './business_impact_review';
import { checkRepresentativeCuts } from './representative_cuts';
import {
  checkRetentionCoverage,
  checkRetentionEntry,
  checkRetentionPresentation,
  checkSourceContext,
  sourceTarget,
} from './retention_coverage';

type Node = { id: number; ord: number; name: string };
type Edge = { from: Node; to: Node; edge: { index: number; name: string; type: string }; bookkeeping?: boolean };
type Source = {
  file: string;
  display_file?: string;
  source_sha256: string;
  line: number;
  column: number;
  quote: string;
  verification: string;
  provenance: string;
  snapshot_sha256: string;
  target_id: number;
  holding_edge_index?: number;
  target_ref?: string;
  generated_site?: {
    script_id: number;
    script: string;
    line: number;
    column: number;
    byte_offset: number;
    token: string;
    generated_sha256: string;
    map_sha256: string;
    map_source: string;
  };
  excerpt: { line: number; text: string }[];
  source_line_count?: number;
};
type Origin = { role: ReferenceOrigin['role']; text: string; edge_index?: number; source_indices: number[] };
type Spec = {
  path_ref: string;
  from_id: number;
  steps: {
    to_id: number;
    text: string;
    source_indices: number[];
    source_gap?: string;
    origin_annotations?: Origin[];
  }[];
};
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid finding retention path or source evidence');
}

/** Rebuild links and excerpts from the referenced sample, never from labels in the explanation. */
export function importRetentionPath(
  evidence: Record<string, unknown>,
  finding: Record<string, unknown>,
  refs: string[],
  context: BtsResidualContext,
  anchors: ResidualFinding['representativeObjects'],
  conclusions: string[],
  trace: MemoryAnalysisResult,
): ResidualFinding['retentionPath'] {
  if (finding['retention_path'] === undefined) return undefined;
  const spec = finding['retention_path'] as Spec & {
    branches?: Spec[];
    root_context?: Spec;
    origin_gaps?: Partial<Record<'site' | 'trigger', string>>;
  };
  check(spec && (spec.branches === undefined || Array.isArray(spec.branches)));
  const sections = [spec, ...(spec.branches ?? [])].map((s) => importSection(evidence, finding, refs, context, s));
  const [main, ...branches] = sections;
  check(main);
  const witnesses = sections.map((s) => s.witness);
  const nodes = (anchors ?? []).map((a) => ({
    label: a.label,
    id: a.nodeId,
    ord: a.nodeIndex,
    hash: context.snapshots.find((s) => s.snapshotId === a.snapshotId)?.sha256,
  }));
  checkRetentionCoverage(finding['id'], witnesses, nodes, evidence['queries'], conclusions, true);
  checkRetentionEntry(finding['id'], witnesses, nodes, evidence['queries'], conclusions, context.slotId);
  const upstream = spec.root_context && importSection(evidence, finding, refs, context, spec.root_context);
  const snapshot = (
    evidence['snapshots'] as { sha256: string; source_scripts?: unknown[]; prototype_method_audits?: unknown[] }[]
  ).find((s) => s.sha256 === main.witness.hash);
  checkRetentionPresentation(
    finding['id'],
    spec,
    witnesses,
    nodes,
    conclusions,
    context.slotId,
    upstream?.witness,
    evidence['source_evidence'] as Source[] | undefined,
    evidence['source_materials'] as unknown[] | undefined,
    snapshot?.source_scripts,
    evidence['queries'] as unknown[],
    traceSourceBindings(trace, evidence['residual_context'], main.witness.hash),
    snapshot?.prototype_method_audits,
  );
  check(!upstream?.section.origins);
  checkPageObjectReview(evidence, finding, witnesses, trace);
  checkBusinessImpactReview(evidence, finding, witnesses);
  const cuts = finding['representative_cuts'];
  if (cuts !== undefined || evidence['schema_version'] === '1.5') {
    const snapshot = (evidence['snapshots'] as { sha256: string }[]).find((s) => s.sha256 === main.witness.hash);
    checkRepresentativeCuts(
      cuts,
      snapshot,
      context.slotId,
      nodes.map((n) => n.id),
      witnesses.map((w) => w.endpoints.at(-1)),
    );
  }
  return {
    snapshotId: main.snapshotId,
    ...main.section,
    rootContext: upstream!.section.steps,
    ...(cuts
      ? { representativeCuts: cuts as NonNullable<ResidualFinding['retentionPath']>['representativeCuts'] }
      : {}),
    ...(spec.origin_gaps ? { originGaps: spec.origin_gaps } : {}),
    ...(branches.length ? { branches: branches.map((s) => s.section) } : {}),
  };
}

function importSection(
  evidence: Record<string, unknown>,
  finding: Record<string, unknown>,
  refs: string[],
  context: BtsResidualContext,
  spec: Spec,
) {
  const match = /^\/queries\/(\d+)\/samples\/(\d+)\/(?:path|paths\/(\d+))$/.exec(spec?.path_ref);
  check(
    match &&
      refs.includes(spec.path_ref) &&
      Array.isArray(spec.steps) &&
      spec.steps.length &&
      Number.isSafeInteger(spec.from_id),
  );
  const queries = evidence['queries'] as { samples: { snapshot_sha256: string; path: Edge[]; paths?: Edge[][] }[] }[];
  const sample = queries?.[Number(match[1])]?.samples?.[Number(match[2])];
  const snapshots = context.snapshots.filter((s) => s.sha256 === sample?.snapshot_sha256);
  const snap = (
    evidence['snapshots'] as {
      sha256: string;
      node_count: number;
      source_scripts?: { script_id: number; filename: string }[];
    }[]
  ).find((s) => s.sha256 === sample?.snapshot_sha256);
  check(sample && snapshots.length === 1 && snap && Number.isSafeInteger(snap.node_count));
  const path = match[3] === undefined ? sample.path : sample.paths?.[Number(match[3])];
  check(Array.isArray(path));
  let at = path.findIndex((e) => e.from?.id === spec.from_id);
  check(at >= 0);
  const start = at;
  const node = (n: Node) => {
    check(
      n &&
        typeof n.name === 'string' &&
        Number.isSafeInteger(n.id) &&
        n.id >= 0 &&
        Number.isSafeInteger(n.ord) &&
        n.ord >= 0 &&
        n.ord < snap.node_count,
    );
    return {
      nodeId: n.id,
      nodeIndex: n.ord,
      label: `${n.name.replace(/ \[(?:holder )?(?:slot=\d+|untracked)\]$/, '')}@${n.id}`,
    };
  };
  const origins: ReferenceOrigin[] = [];
  const steps = spec.steps.map((step, stepIndex) => {
    const start = at;
    const first = path[at];
    check(
      first &&
        typeof step?.text === 'string' &&
        step.text.trim() &&
        step.text.length <= 2000 &&
        Number.isSafeInteger(step.to_id),
    );
    const nodes = [node(first.from)],
      edges: string[] = [],
      ids = new Set([first.from.id]);
    do {
      const e = path[at],
        prev = path[at - 1];
      check(
        e &&
          e.edge &&
          typeof e.edge.type === 'string' &&
          e.edge.type &&
          e.edge.type !== 'weak' &&
          !e.bookkeeping &&
          typeof e.edge.name === 'string' &&
          !ids.has(e.to?.id) &&
          (!prev || (prev.to.id === e.from.id && prev.to.ord === e.from.ord)),
      );
      nodes.push(node(e.to));
      ids.add(e.to.id);
      edges.push(`${e.edge.type}:${e.edge.name}`);
      at++;
    } while (nodes[nodes.length - 1]!.nodeId !== step.to_id);
    const indices = step.source_indices;
    // The standalone analyzer renders step.text verbatim. A heap-only reason must be visible there too.
    const gap = step.source_gap;
    if (
      !Array.isArray(indices) ||
      (indices.length ? gap !== undefined : typeof gap !== 'string' || !gap.trim() || !step.text.includes(gap.trim()))
    ) {
      throw new Error(
        `Invalid retention path for finding ${finding['id']}, step ${stepIndex + 1} (@${first.from.id} → @${step.to_id}): ` +
          'set step.source_indices to aligned holding-source citations; origin_annotations do not supply step code. ' +
          'For a heap-only step use source_indices: [] and include its concrete source_gap reason in step.text.',
      );
    }
    const source = (i: number) => {
      const s = (evidence['source_evidence'] as Source[] | undefined)?.[i];
      check(
        Number.isSafeInteger(i) &&
          i >= 0 &&
          refs.includes(`/source_evidence/${i}`) &&
          s &&
          s.snapshot_sha256 === snap.sha256 &&
          ids.has(s.target_id) &&
          ((s.target_ref === undefined && s.holding_edge_index === undefined) || sourceTarget(queries, s)) &&
          (s.holding_edge_index === undefined ||
            path
              .slice(start, at)
              .some(
                (e) => e.edge.index === s.holding_edge_index && (s.target_id === e.from.id || s.target_id === e.to.id),
              )) &&
          ['snapshot_exact', 'release_correlated'].includes(s.provenance) &&
          s.verification === 'file-position-and-quote' &&
          /^[0-9a-f]{64}$/.test(s.source_sha256) &&
          typeof s.file === 'string' &&
          (s.display_file === undefined || typeof s.display_file === 'string') &&
          Number.isSafeInteger(s.line) &&
          s.line > 0 &&
          Number.isSafeInteger(s.column) &&
          s.column > 0 &&
          typeof s.quote === 'string' &&
          s.quote.length &&
          s.quote.length <= 704 &&
          Array.isArray(s.excerpt),
      );
      const hit = s.excerpt.find((r) => r.line === s.line);
      checkSourceContext(s);
      check(hit && typeof hit.text === 'string' && hit.text.slice(s.column - 1).startsWith(s.quote));
      const rows = s.excerpt
        .filter((r) => Math.abs(r.line - s.line) <= 3)
        .map((r) => {
          check(Number.isSafeInteger(r.line) && r.line > 0 && typeof r.text === 'string');
          if (r.text.length <= 1024) return { line: r.line, text: r.text };
          const start = r.line === s.line ? Math.max(0, s.column - 1 - 120) : 0;
          return {
            line: r.line,
            text: (start ? '…' : '') + r.text.slice(start, start + 960) + (start + 960 < r.text.length ? '…' : ''),
          };
        });
      return {
        original: s,
        excerpt: {
          file: s.file,
          ...(s.display_file ? { displayFile: s.display_file } : {}),
          line: s.line,
          sha256: s.source_sha256,
          releaseCorrelated: s.provenance === 'release_correlated',
          rows,
        },
      };
    };
    const sources = indices.map((i) => source(i).excerpt);
    const annotations = step.origin_annotations ?? [];
    check(Array.isArray(annotations));
    for (const a of annotations) {
      check(
        a &&
          ['site', 'trigger', 'candidate'].includes(a.role) &&
          typeof a.text === 'string' &&
          a.text.trim() &&
          a.text.length <= 2000 &&
          Array.isArray(a.source_indices) &&
          a.source_indices.length,
      );
      const e = a.role === 'candidate' ? undefined : path.slice(start, at).find((e) => e.edge.index === a.edge_index);
      check(a.role === 'candidate' ? a.edge_index === undefined : Number.isSafeInteger(a.edge_index) && e);
      origins.push({
        role: a.role,
        text: a.text,
        ...(e ? { witness: { from: node(e.from), edge: `${e.edge.type}:${e.edge.name}`, to: node(e.to) } } : {}),
        sources: a.source_indices.map((i) => {
          const { original: s, excerpt } = source(i);
          check(!e || s.target_id === e.from.id || s.target_id === e.to.id);
          const g = s.generated_site;
          let generatedFile: string | undefined;
          if (g !== undefined) {
            const materials = evidence['source_materials'] as
              | {
                  producer: string;
                  status: string;
                  alignment: string;
                  kind: string;
                  snapshot_sha256: string;
                  script_id: number;
                  sha256: string;
                  file?: string;
                }[]
              | undefined;
            const matches = (kind: string, hash: string) =>
              /^[a-f0-9]{64}$/.test(hash) &&
              materials?.some(
                (m) =>
                  m.producer === 'symbolize-snapshot' &&
                  m.kind === kind &&
                  m.status === 'resolved' &&
                  ['snapshot_exact', 'release_correlated'].includes(m.alignment) &&
                  m.snapshot_sha256 === snap.sha256 &&
                  m.script_id === g.script_id &&
                  m.sha256 === hash,
              );
            check(
              g &&
                Number.isSafeInteger(g.script_id) &&
                Number.isSafeInteger(g.byte_offset) &&
                g.byte_offset >= 0 &&
                Number.isSafeInteger(g.line) &&
                g.line > 0 &&
                Number.isSafeInteger(g.column) &&
                g.column > 0 &&
                typeof g.token === 'string' &&
                g.token.trim() &&
                g.token.length <= 160 &&
                typeof g.map_source === 'string' &&
                g.map_source &&
                snap.source_scripts?.some((s) => s.script_id === g.script_id && s.filename === g.script) &&
                matches('generated-js', g.generated_sha256) &&
                matches('sourcemap', g.map_sha256),
            );
            generatedFile = materials?.find(
              (m) =>
                m.kind === 'generated-js' &&
                m.snapshot_sha256 === snap.sha256 &&
                m.script_id === g.script_id &&
                m.sha256 === g.generated_sha256 &&
                m.status === 'resolved' &&
                m.producer === 'symbolize-snapshot',
            )?.file;
          }
          return {
            ...excerpt,
            column: s.column,
            quote: s.quote,
            ...(g
              ? {
                  generated: {
                    script: g.script,
                    ...(generatedFile ? { file: generatedFile, sha256: g.generated_sha256 } : {}),
                    line: g.line,
                    column: g.column,
                    byteOffset: g.byte_offset,
                    token: g.token,
                  },
                }
              : {}),
          };
        }),
      });
    }
    return { text: step.text, nodes, edges, sources };
  });
  return {
    snapshotId: snapshots[0]!.snapshotId,
    witness: { hash: snap.sha256, path, start, end: at, endpoints: spec.steps.map((s) => s.to_id) },
    section: { steps, ...(origins.length ? { origins } : {}) },
  };
}
