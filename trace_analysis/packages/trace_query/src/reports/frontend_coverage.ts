// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.
import { execFileSync } from 'child_process';
import type { AnalysisTiming } from './analysis_run';
import * as fs from 'fs';
import * as path from 'path';
import type { MemoryAnalysisResult } from '../types/memory_analysis';
import { prepareFrontend, type PreparedFrontend } from './frontend_sources';
import type { SourcePreparation } from './source_preparation';

interface Pair {
  snapshotSha256: string;
  instanceId: number;
  scriptId: number;
  filename: string;
  projectId: string;
  generatedSha256: string;
}
export interface UnboundScript extends Pair {
  failure: string;
  matched: number;
  mismatched: number;
  reason: string;
  /** Threshold used by the selected analyzer to accept unnamed definitions. */
  minPositionsWithoutNames?: number;
}
type Inventory = {
  projects?: Pick<PreparedFrontend['projects'][number], 'id' | 'scriptPrefixes'>[];
  artifacts?: Pick<
    PreparedFrontend['artifacts'][number],
    'projectId' | 'script' | 'scriptSha256' | 'snapshotBindings'
  >[];
};
const key = (r: Pair) =>
  JSON.stringify([r.snapshotSha256, r.instanceId, r.scriptId, r.filename, r.projectId, r.generatedSha256]);

// Scope comes from the acquisition/instance association, never from a viewN
// number. Include repeated captures, including cleared and trend-only findings.
function worklist(result: MemoryAnalysisResult, ledger: SourcePreparation, inventory: Inventory) {
  const work = [];
  for (const snapshot of result.snapshots) {
    if (
      snapshot.integrity !== 'complete' ||
      snapshot.identityError ||
      snapshot.instanceId === undefined ||
      !snapshot.sha256
    )
      continue;
    const instanceId = snapshot.instanceId,
      sha = snapshot.sha256;
    const pages = result.pages?.filter((p) => p.instanceId === instanceId) ?? [];
    const page = pages.length === 1 ? pages[0] : undefined;
    const scoped = (inventory.artifacts ?? []).filter((a) => {
      if (!a.snapshotBindings) return false;
      const releases =
        ledger.gecko?.resources.filter(
          (r) => (r.state === 'prepared' || r.state === 'partial') && r.projectId === a.projectId,
        ) ?? [];
      if (!releases.length) return a.snapshotBindings.some((b) => b.instanceId === instanceId);
      return (
        !!page &&
        releases.some(
          (r) =>
            'instances' in r &&
            r.instances.some(
              (scope) =>
                scope.instanceId === instanceId &&
                (scope.processUpid === undefined ||
                  scope.processUpid === (page.processUpid ?? page.resourceProcessUpid)),
            ),
        )
      );
    });
    if (!scoped.length) continue;
    if (
      !Number.isSafeInteger(snapshot.sliceId) ||
      snapshot.sliceId < 0 ||
      !Number.isSafeInteger(instanceId) ||
      instanceId < 0 ||
      !/^[a-f0-9]{64}$/.test(sha)
    )
      throw new Error('Invalid snapshot identity in frontend preflight worklist');
    const saved = result.frontendSources?.snapshots?.[snapshot.snapshotId];
    if (saved?.sha256 !== sha || !saved.locations.nodes)
      throw new Error(
        `Missing preliminary script inventory for slice ${snapshot.sliceId}; package the preliminary report with its prepared sources.`,
      );
    const offsets = new Map<number, Set<number>>();
    for (const n of Object.values(saved.locations.nodes)) {
      let positions = offsets.get(n.scriptId);
      if (!positions) offsets.set(n.scriptId, (positions = new Set()));
      if (n.offset !== undefined) positions.add(n.offset);
    }
    for (const [scriptId, positions] of offsets) {
      if (!Number.isSafeInteger(scriptId) || scriptId < 0)
        throw new Error(`Invalid script ID for slice ${snapshot.sliceId}`);
      const filename = saved.locations.bindings?.[scriptId]?.script;
      if (!filename) throw new Error(`Missing runtime filename for slice ${snapshot.sliceId} script ${scriptId}`);
      const name = filename.replace(/[?#].*$/, '');
      for (const artifact of scoped) {
        const project = inventory.projects?.find((p) => p.id === artifact.projectId);
        if (project?.scriptPrefixes?.length && !project.scriptPrefixes.some((prefix) => name.startsWith(prefix)))
          continue;
        if (path.posix.basename(name) !== path.basename(artifact.script)) continue;
        work.push({
          snapshot,
          artifact,
          positions: positions.size,
          sameName: Object.values(saved.locations.bindings!).filter((b) => b.script === filename).length,
          pair: {
            instanceId,
            snapshotSha256: sha,
            scriptId,
            filename,
            projectId: artifact.projectId,
            generatedSha256: artifact.scriptSha256,
          },
        });
      }
    }
  }
  return work;
}

export function checkFrontendCoverage(result: MemoryAnalysisResult, ledger: SourcePreparation, inventory: Inventory) {
  const work = worklist(result, ledger, inventory);
  const receipts = ledger.frontend.binding?.unboundScripts ?? [];
  if (!Array.isArray(receipts)) throw new Error('Expected per-script frontend preflight results.');
  const failures = new Map(receipts.map((r) => [key(r), r]));
  const missing: string[] = [];
  const captureKey = (p: Pair) => JSON.stringify([p.instanceId, p.snapshotSha256, p.scriptId, p.filename]);
  const bound = new Set<string>(),
    selected = new Set<string>();
  for (const { snapshot, artifact, pair: p } of work) {
    if (
      !artifact.snapshotBindings?.some(
        (b) =>
          b.sha256 === p.snapshotSha256 &&
          b.instanceId === p.instanceId &&
          b.scriptId === p.scriptId &&
          b.filename === p.filename &&
          (!b.crossSnapshot || b.crossSnapshot.traceSha256 === result.artifacts?.trace.sha256),
      )
    )
      continue;
    if (selected.has(captureKey(p)))
      throw new Error(
        `Ambiguous frontend binding for slice ${snapshot.sliceId} script ${p.scriptId}. Verify the release scope before finalizing.`,
      );
    selected.add(captureKey(p));
    bound.add(key(p));
  }
  for (const { snapshot, positions, sameName, pair: p } of work) {
    if (bound.has(key(p))) continue;
    const r = failures.get(key(p));
    if (
      r &&
      r.reason?.trim() &&
      Number.isSafeInteger(r.matched) &&
      r.matched >= 0 &&
      Number.isSafeInteger(r.mismatched) &&
      ((r.failure === 'insufficient-evidence' &&
        r.mismatched === 0 &&
        r.matched === positions &&
        Number.isSafeInteger(r.minPositionsWithoutNames) &&
        r.matched < r.minPositionsWithoutNames!) ||
        (r.failure === 'ambiguous' && sameName > 1 && r.mismatched === 0) ||
        (r.failure === 'unsupported-locations' && !positions) ||
        (r.failure === 'eliminated' && r.mismatched > 0 && selected.has(captureKey(p))))
    )
      continue;
    missing.push(`instance ${p.instanceId}, slice ${snapshot.sliceId}, script ${p.scriptId}: ${p.filename}`);
  }
  if (missing.length)
    throw new Error(
      `Incomplete snapshot viewer bindings (${missing.length} unchecked or conflicting pairs). Run frontend-check-snapshots on all captures, including trend/cleared pages:\n${missing.join('\n')}`,
    );
}

type Proof = {
  status: string;
  confidence: string;
  snapshot_sha256: string;
  generated_sha256: string;
  filename: string;
  script_id: number | null;
  reason: string;
  failure_kind?: string;
  cross_snapshot?: unknown;
  policy?: { min_positions_without_names: number };
  candidates: { script_id: number; matched: number; mismatched: number; status: string }[];
};

export function checkAllFrontendSnapshots(
  dataFile: string,
  manifest: PreparedFrontend,
  analyzer: string,
  directory: string,
  ledger: SourcePreparation,
  timing?: AnalysisTiming,
) {
  if (ledger.frontend.state !== 'prepared' || ledger.frontend.manifestDigest !== manifest.digest)
    throw new Error('Use the same prepared frontend manifest and release ledger for this run.');
  const result = JSON.parse(fs.readFileSync(dataFile, 'utf8')) as MemoryAnalysisResult;
  const script = path.join(analyzer, 'scripts/source-preflight.js');
  if (!fs.statSync(script).isFile()) throw new Error(`Missing selected analyzer preflight: ${script}`);
  const work = worklist(result, ledger, manifest),
    projects = structuredClone(manifest.projects);
  fs.mkdirSync(directory, { recursive: false }); // Proofs and updated inputs belong to a fresh run directory.
  const unboundScripts: UnboundScript[] = [];
  let matched = 0,
    corroborated = 0;
  const groups = new Map<string, typeof work>();
  for (const item of work) {
    const group = groups.get(item.snapshot.snapshotId);
    if (group) group.push(item);
    else groups.set(item.snapshot.snapshotId, [item]);
  }
  for (const group of groups.values()) {
    const snap = group[0]!.snapshot;
    if (!snap.outputPath) throw new Error(`Missing heap file for slice ${snap.sliceId}`);
    const heapPath = path.resolve(path.dirname(dataFile), snap.outputPath);
    const entries = Array.from(
      new Map(
        group.map(({ artifact, pair }) => [
          JSON.stringify([artifact.script, pair.filename]),
          {
            filename: pair.filename,
            generated_file: artifact.script,
            generated_sha256: artifact.scriptSha256,
            snapshot_sha256: snap.sha256,
          },
        ]),
      ).values(),
    );
    const list = path.join(directory, `${snap.sliceId}-inputs.json`),
      out = path.join(directory, `${snap.sliceId}-results.json`);
    fs.writeFileSync(list, JSON.stringify(entries));
    const preflight = () =>
      execFileSync(
        process.execPath,
        [
          script,
          '--snapshot',
          heapPath,
          '--sources',
          list,
          '--trace-analysis',
          dataFile,
          '--output',
          out,
        ],
        { stdio: ['ignore', 'ignore', 'inherit'] },
      );
    if (timing)
      timing.measure(
        `source-preflight · instance ${snap.instanceId ?? '?'} · slice ${snap.sliceId} · ${entries.length} JS`,
        preflight,
      );
    else preflight();
    const proofs: Proof[] = JSON.parse(fs.readFileSync(out, 'utf8')).sources;
    for (const { artifact, pair } of group) {
      const proof = proofs.find(
        (p) =>
          p.snapshot_sha256 === pair.snapshotSha256 &&
          p.generated_sha256 === pair.generatedSha256 &&
          p.filename === pair.filename,
      );
      if (!proof) throw new Error(`Preflight omitted ${key(pair)}`);
      const file = projects
        .find((p) => p.id === artifact.projectId)!
        .artifactFiles!.find((f) => f.script === artifact.script)!;
      // Replace previously selected proofs for this exact capture/URL; keep other explicitly scoped inputs.
      file.snapshotChecks = file.snapshotChecks!.filter((c) => {
        if (c.instanceId !== pair.instanceId) return true;
        const old = JSON.parse(fs.readFileSync(c.preflight, 'utf8'));
        return (
          old.snapshot_sha256 !== pair.snapshotSha256 ||
          old.filename !== pair.filename ||
          old.script_id !== pair.scriptId
        );
      });
      if (proof.status === 'matched' && proof.confidence === 'high' && proof.script_id === pair.scriptId) {
        const receipt = path.join(directory, `${snap.sliceId}-${pair.scriptId}-${artifact.scriptSha256}.json`);
        fs.writeFileSync(receipt, JSON.stringify(proof, null, 2));
        file.snapshotChecks.push({ instanceId: pair.instanceId, preflight: receipt });
        matched++;
        if (proof.cross_snapshot) corroborated++;
      } else {
        const candidate = proof.candidates?.find((c) => c.script_id === pair.scriptId);
        unboundScripts.push({
          ...pair,
          failure: candidate?.status === 'eliminated' ? 'eliminated' : (proof.failure_kind ?? 'invalid-input'),
          matched: candidate?.matched ?? 0,
          mismatched: candidate?.mismatched ?? 0,
          reason: proof.reason,
          ...(proof.policy ? { minPositionsWithoutNames: proof.policy.min_positions_without_names } : {}),
        });
      }
    }
  }
  const updated = prepareFrontend({ version: 1, projects }, directory);
  const info = { manifestDigest: updated.digest, checkedPairs: work.length, matched, corroborated, unboundScripts };
  fs.writeFileSync(path.join(directory, 'coverage.json'), JSON.stringify(info, null, 2));
  fs.writeFileSync(path.join(directory, 'frontend-manifest.json'), JSON.stringify(updated, null, 2));
  return info;
}
