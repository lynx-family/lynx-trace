// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.

import { isAbsolute, posix } from 'path';

import type { MemoryAnalysisResult } from '../types/memory_analysis';
import type { GeckoPageScope } from '../queries/query_page_metadata';
import { geckoTupleKey, type GeckoTuple } from '../types/page_metadata';

import type { PreparedFrontend } from './frontend_sources';
import { checkFrontendCoverage, type UnboundScript } from './frontend_coverage';

type SourceKind = 'frontend' | 'lynx';

export interface SourceDecision {
  state: 'prepared' | 'not-provided' | 'opted-out' | 'pending' | 'aborted';
  reason?: string;
  /** Verbatim user decision; tool diagnostics are not user decisions. */
  userStatement?: string;
  manifestDigest?: string;
  binding?: {
    state: 'verified' | 'limited' | 'pending' | 'mismatch';
    /** All exported snapshot hashes reviewed for this source group. */
    snapshotSha256s: string[];
    reason: string;
    limitation?: 'no-locations' | 'insufficient-evidence' | 'unused-artifacts' | 'no-snapshots' | 'no-map';
    /** Measured negative results only. A digest list or prose gap does not establish viewer coverage. */
    unboundScripts?: UnboundScript[];
  };
}

type GeckoRegion = 'cn' | 'row';

/** Use a binary suffix: Chrome ignores download names on file:// and previews .js files. */
export function geckoDownloadFile(artifact: { path: string; sha256: string }): string | undefined {
  if (!/^[a-f0-9]{64}$/.test(artifact.sha256)) return undefined;
  const name = posix.basename(artifact.path).replace(/[<>:"\\|?*\x00-\x1f]/g, '_');
  return `gecko-artifacts/${artifact.sha256}/${!name || name === '.' || name === '..' ? 'artifact' : name}.bin`;
}

interface GeckoArtifact {
  kind: 'template' | 'javascript' | 'sourcemap';
  path: string;
  sizeBytes: number;
  sha256: string;
  /** The decoded JS path if a map is not stored as <jsPath>.map. */
  jsPath?: string;
  /** Verified download in the work directory, consumed when packaging the report. */
  localFile?: string;
}

const scmMapFailureStages = ['provenance', 'download', 'archive', 'match', 'validation'] as const;

export interface GeckoSourceMapFailure {
  jsPath: string;
  gecko: { status: string; releaseId?: string; message?: string };
  scm: {
    stage: (typeof scmMapFailureStages)[number];
    repo?: string;
    version?: string;
    message: string;
  };
}

type AcquiredGeckoResource = {
  instances: GeckoPageScope[];
  projectId: string;
  artifacts: GeckoArtifact[];
} & ({ state: 'prepared' } | { state: 'partial'; sourceMapFailures: GeckoSourceMapFailure[] });

export type GeckoResourceDecision = GeckoTuple &
  (
    | { state: 'pending' }
    | { state: 'skipped'; projectId?: string; userStatement: string }
    | {
        state: 'failed';
        instances: GeckoPageScope[];
        error: { stage: string; message: string; attemptedRegions?: GeckoRegion[] };
      }
    | AcquiredGeckoResource
  );

/** Agent-authored preparation ledger. Never infer consent from missing files or tool output. */
export interface SourcePreparation {
  version: 1;
  frontend: SourceDecision;
  lynx: SourceDecision;
  /** Internal release outcomes, independent of snapshot binding and decisions on supplied sources. */
  gecko?: {
    region?: GeckoRegion;
    resources: GeckoResourceDecision[];
  };
}

const kinds: SourceKind[] = ['frontend', 'lynx'];
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/** Validate the saved identity, not the directory spelling returned by a Gecko lookup.
 * A partially observed or conflicting Trace tuple cannot disprove an independently verified association. */
export function checkGeckoPageAssociations(
  resources: GeckoResourceDecision[] | undefined,
  pages: MemoryAnalysisResult['pages'] = [],
): void {
  if (!resources?.length) return;
  const byInstance = new Map<number, typeof pages>();
  for (const page of pages) {
    if (page.instanceId < 0) continue;
    const group = byInstance.get(page.instanceId);
    if (group) group.push(page);
    else byInstance.set(page.instanceId, [page]);
  }
  for (const r of resources) {
    if (!('instances' in r)) continue;
    for (const scope of r.instances ?? []) {
      const candidates = (byInstance.get(scope.instanceId) ?? []).filter(
        (p) => scope.processUpid === undefined || (p.processUpid ?? p.resourceProcessUpid) === scope.processUpid,
      );
      if (candidates.length > 1 && scope.processUpid === undefined)
        throw new Error(
          `Gecko instance ${scope.instanceId} is ambiguous; preserve processUpid from the preflight worklist.`,
        );
      for (const p of candidates) {
        const { gecko_channel, gecko_bundle, res_version } = p.metadata ?? {};
        if (!gecko_channel || !gecko_bundle || !res_version) continue;
        const expected = geckoTupleKey({ gecko_channel, gecko_bundle, res_version });
        if (expected !== geckoTupleKey(r))
          throw new Error(
            `Gecko acquisition tuple ${geckoTupleKey(r)} does not match instance ${p.instanceId} (upid ${p.processUpid ?? p.resourceProcessUpid ?? '?'}): expected ${expected}. Preserve the page-metadata worklist identity in source-preparation.json; data.bundle is only a lookup directory.`,
          );
      }
    }
  }
}

export function checkSourcePreparation(
  value: SourcePreparation | undefined,
  phase: 'analysis' | 'report',
  manifests: { frontend?: PreparedFrontend; lynx?: PreparedFrontend },
  result?: MemoryAnalysisResult,
): SourcePreparation {
  const fail: (message: string) => never = (message) => {
    throw new Error(`Source preparation blocked: ${message}`);
  };
  if (!value || value.version !== 1) {
    fail('provide --source-preparation <json> with frontend and lynx decisions; missing input is not an opt-out.');
  }
  const ledger = value;
  if (ledger.gecko) {
    const { region, resources } = ledger.gecko;
    if (!Array.isArray(resources) || (region !== undefined && region !== 'cn' && region !== 'row')) {
      fail('invalid Gecko worklist or region.');
    }
    const artifacts = manifests.frontend?.artifacts ?? result?.frontendSources?.artifacts ?? [];
    const offlineReport =
      phase === 'report' && ledger === result?.sourcePreparation && !manifests.frontend && !manifests.lynx;
    const seen = new Set<string>();
    for (const entry of resources) {
      if (!entry || ![entry.gecko_channel, entry.gecko_bundle, entry.res_version].every(nonempty)) {
        fail('incomplete Gecko tuple; keep res_version as text.');
      }
      const key = geckoTupleKey(entry);
      if (seen.has(key)) fail('duplicate Gecko resource decision.');
      seen.add(key);
      const reject = (message: string) =>
        fail(`Gecko ${entry.gecko_channel}/${entry.gecko_bundle}@${entry.res_version}: ${message}`);
      if (entry.state === 'skipped') {
        // Only for ledgers produced before failures were recorded automatically.
        if (
          !nonempty(entry.userStatement) ||
          (ledger.frontend?.state !== 'opted-out' && artifacts.some((a) => a.projectId === entry.projectId))
        )
          reject('legacy skip requires the recorded user decision and no active artifacts for this release.');
        continue;
      }
      if (entry.state !== 'prepared' && entry.state !== 'partial' && entry.state !== 'failed') {
        reject('finish the acquisition or record its failure before analysis.');
        continue;
      }
      const legacyReport =
        offlineReport && entry.state === 'prepared' && entry.instances === undefined && entry.artifacts === undefined;
      if (
        !legacyReport &&
        (!Array.isArray(entry.instances) ||
          entry.instances.some(
            (scope) =>
              !scope ||
              !Number.isSafeInteger(scope.instanceId) ||
              scope.instanceId < 0 ||
              (scope.processUpid !== undefined && (!Number.isSafeInteger(scope.processUpid) || scope.processUpid < 0)),
          ))
      )
        reject('record the associated instances, or an empty list when none can be verified.');
      if (entry.state === 'failed') {
        const { error } = entry;
        if (
          !error ||
          !nonempty(error.stage) ||
          !nonempty(error.message) ||
          (error.attemptedRegions !== undefined &&
            (!Array.isArray(error.attemptedRegions) ||
              error.attemptedRegions.some((value) => value !== 'cn' && value !== 'row')))
        )
          reject('record the failing step and actual error message.');
        continue;
      }
      if (
        !region ||
        !nonempty(entry.projectId) ||
        (!legacyReport &&
          (!Array.isArray(entry.artifacts) ||
            !entry.artifacts.some((item) => item?.kind === 'template') ||
            !entry.artifacts.some((item) => item?.kind === 'javascript') ||
            entry.artifacts.some(
              (item) =>
                !item ||
                !['template', 'javascript', 'sourcemap'].includes(item.kind) ||
                !nonempty(item.path) ||
                (item.jsPath !== undefined && (item.kind !== 'sourcemap' || !nonempty(item.jsPath))) ||
                !Number.isSafeInteger(item.sizeBytes) ||
                item.sizeBytes <= 0 ||
                typeof item.sha256 !== 'string' ||
                !/^[a-f0-9]{64}$/.test(item.sha256) ||
                (item.localFile !== undefined &&
                  (!nonempty(item.localFile) || !isAbsolute(item.localFile) || item.localFile.includes('\0'))),
            )))
      ) {
        reject(
          'full or partial acquisition requires the resolved region, project ID and downloaded artifact inventory.',
        );
      }
      if (entry.state === 'partial' || !offlineReport) {
        const javascript = new Set(entry.artifacts.filter((a) => a.kind === 'javascript').map((a) => a.path));
        const maps = new Set<string>();
        for (const artifact of entry.artifacts) {
          if (artifact.kind !== 'sourcemap') continue;
          const js = artifact.jsPath ?? (artifact.path.endsWith('.map') ? artifact.path.slice(0, -4) : '');
          if (!javascript.has(js) || maps.has(js)) reject('associate each SourceMap with one downloaded JS path.');
          maps.add(js);
        }
        const failures = new Set<string>();
        if (entry.state === 'partial') {
          if (!Array.isArray(entry.sourceMapFailures) || !entry.sourceMapFailures.length)
            reject('partial acquisition requires SourceMap failures.');
          for (const failure of entry.sourceMapFailures) {
            if (
              !failure ||
              !javascript.has(failure.jsPath) ||
              maps.has(failure.jsPath) ||
              failures.has(failure.jsPath) ||
              !nonempty(failure.gecko?.status) ||
              failure.gecko.status === 'ready' ||
              (failure.gecko.releaseId !== undefined && !nonempty(failure.gecko.releaseId)) ||
              (failure.gecko.message !== undefined && !nonempty(failure.gecko.message)) ||
              !failure.scm ||
              !scmMapFailureStages.includes(failure.scm.stage) ||
              !nonempty(failure.scm.message) ||
              (failure.scm.repo !== undefined && !nonempty(failure.scm.repo)) ||
              (failure.scm.version !== undefined && !nonempty(failure.scm.version)) ||
              (failure.scm.stage !== 'provenance' && (!failure.scm.repo || !failure.scm.version))
            )
              reject('record the Gecko status and exact SCM fallback failure for each missing SourceMap.');
            failures.add(failure.jsPath);
          }
        }
        if (maps.size + failures.size !== javascript.size)
          reject(
            'each downloaded JS requires its verified SourceMap or a recorded SCM fallback failure in a partial acquisition.',
          );
      }
      if (ledger.frontend?.state !== 'opted-out') {
        const scoped = artifacts.filter((a) => a.projectId === entry.projectId);
        if (
          ledger.frontend?.state !== 'prepared' ||
          !scoped.length ||
          !scoped.every((a) => Array.isArray(a.snapshotBindings))
        ) {
          reject('register the downloaded scripts with snapshot-scoped bindings.');
        }
      }
    }
    if (phase === 'report') checkGeckoPageAssociations(resources, result?.pages);
  }
  for (const kind of kinds) {
    const decision = ledger[kind];
    const manifest = manifests[kind];
    const previous = result?.sourcePreparation?.[kind];
    const savedProjects = result?.frontendSources?.projects?.filter(
      (project) => Boolean(project.lynx) === (kind === 'lynx'),
    );
    if (!decision || !['prepared', 'not-provided', 'opted-out', 'pending', 'aborted'].includes(decision.state)) {
      fail(`${kind}: missing or invalid decision.`);
    }
    if (decision.state === 'pending' || decision.state === 'aborted') {
      fail(`${kind}: ${decision.state}; resolve the source failure with the user before continuing.`);
    }
    if (decision.state === 'not-provided') {
      if (kind === 'lynx' || manifest || savedProjects?.length || (previous && previous.state !== 'not-provided')) {
        fail(`${kind}: not-provided cannot replace runtime preparation or a supplied source.`);
      }
      continue;
    }
    if (decision.state === 'opted-out') {
      if (!nonempty(decision.userStatement) || !nonempty(decision.reason)) {
        fail(`${kind}: an opt-out requires the user's actual statement and the affected scope/reason.`);
      }
      if (manifest) fail(`${kind}: do not pass a manifest for an opted-out source group.`);
      continue;
    }
    if (!nonempty(decision.manifestDigest)) fail(`${kind}: prepared requires manifestDigest.`);
    if (phase === 'report' && (manifests.frontend || manifests.lynx) && !manifest) {
      fail(
        `${kind}: pass every prepared group's manifest when refreshing sources, or omit all manifests for offline reuse.`,
      );
    }
    if (manifest) {
      if (manifest.digest !== decision.manifestDigest) fail(`${kind}: manifest digest changed; prepare/recheck it.`);
      if (!manifest.artifacts.length) fail(`${kind}: prepared requires active artifacts; record an opt-out instead.`);
    } else if (
      phase === 'analysis' ||
      previous?.state !== 'prepared' ||
      previous.manifestDigest !== decision.manifestDigest ||
      !savedProjects?.length
    ) {
      fail(
        `${kind}: prepared requires its verified manifest (or the same saved report inventory for offline rerender).`,
      );
    }
    if (decision.binding && ['pending', 'mismatch'].includes(decision.binding.state)) {
      if (kind === 'lynx' && decision.binding.state === 'pending') {
        fail(
          'lynx: binding pending. Check Trace platform against the actual SDK build command first; correct the target or regenerate inputs at the same revision before escalating.',
        );
      }
      fail(`${kind}: known binding failure requires the caller's failure interaction before continuing.`);
    }
    if (phase === 'report') {
      const binding = decision.binding;
      if (!binding || !['verified', 'limited'].includes(binding.state) || !nonempty(binding.reason)) {
        fail(`${kind}: snapshot binding review is pending or mismatched; complete the caller's failure interaction.`);
      }
      if (
        binding.state === 'limited' &&
        !['no-locations', 'insufficient-evidence', 'unused-artifacts', 'no-snapshots', 'no-map'].includes(
          binding.limitation || '',
        )
      ) {
        fail(
          `${kind}: limited requires an evidence-gap category; conflicts/acquisition failures are not evidence gaps.`,
        );
      }
      const expected = [
        ...new Set([
          ...(result?.snapshots.flatMap((snapshot) => (snapshot.sha256 ? [snapshot.sha256] : [])) || []),
          ...Object.values(result?.frontendSources?.snapshots || {}).flatMap((snapshot) =>
            snapshot.sha256 ? [snapshot.sha256] : [],
          ),
        ]),
      ].sort();
      if (
        !Array.isArray(binding.snapshotSha256s) ||
        binding.snapshotSha256s.some((hash) => !nonempty(hash)) ||
        JSON.stringify([...new Set(binding.snapshotSha256s)].sort()) !== JSON.stringify(expected)
      ) {
        fail(`${kind}: binding review must cover the current exported snapshot hashes.`);
      }
      if (kind === 'frontend' && result && (manifest || result.frontendSources))
        checkFrontendCoverage(result, ledger, manifest ?? result.frontendSources!);
    }
  }
  return structuredClone(ledger);
}

/** Remove cached attribution when the user withdraws a whole source group. */
export function discardOptedOutSources(result: MemoryAnalysisResult, ledger: SourcePreparation): void {
  for (const kind of kinds) {
    if (ledger[kind].state !== 'opted-out') continue;
    const warning = `${kind} source assistance opted out by the user: ${ledger[kind].reason}`;
    if (!result.warnings.includes(warning)) result.warnings.push(warning);
  }
  const inventory = result.frontendSources;
  if (!inventory) return;
  const removed = new Set(
    inventory.projects
      ?.filter((project) => ledger[project.lynx ? 'lynx' : 'frontend'].state === 'opted-out')
      .map((project) => project.id) || [],
  );
  if (!removed.size) return;
  const removedScripts = new Set(
    inventory.artifacts?.filter((artifact) => removed.has(artifact.projectId)).map((artifact) => artifact.script),
  );
  inventory.projects = inventory.projects?.filter((project) => !removed.has(project.id));
  inventory.artifacts = inventory.artifacts?.filter((artifact) => !removed.has(artifact.projectId));
  for (const { locations } of Object.values(inventory.snapshots)) {
    for (const [key, location] of Object.entries(locations.nodes)) {
      if (!location.projectId || removed.has(location.projectId)) delete locations.nodes[key];
    }
    if (locations.chains) {
      const old = locations.chains;
      const kept = [
        ...new Set(
          Object.values(locations.nodes)
            .map((n) => n.chainId)
            .filter((id): id is number => id !== undefined),
        ),
      ];
      const ids = new Map(kept.map((id, i) => [id, i]));
      // Several node indices can share a location object in a fresh in-memory report.
      for (const node of new Set(Object.values(locations.nodes))) {
        if (node.chainId !== undefined) node.chainId = ids.get(node.chainId);
      }
      locations.chains = kept.map((id) => old[id]!);
    }
    const bindings = locations.bindings || {};
    for (const [key, binding] of Object.entries(bindings)) {
      binding.candidates = binding.candidates.filter((candidate) => !removed.has(candidate.projectId));
      if (binding.selected && removed.has(binding.selected.projectId)) delete binding.selected;
      if (!binding.candidates.length) delete bindings[key];
    }
    const runtimeMatches = locations.runtimeMatches || {};
    for (const [key, match] of Object.entries(runtimeMatches)) {
      match.candidates = match.candidates.filter((candidate) => !removedScripts.has(candidate.script));
      if (match.selected && removedScripts.has(match.selected)) delete match.selected;
      if (!match.candidates.length) delete runtimeMatches[key];
    }
  }
}
