// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0.

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { extractMemorySnapshot } from '../queries/query_memory_snapshot';
import { MemoryAnalysisResult, MemoryReportSnapshotData } from '../types/memory_analysis';
import { TraceQuery } from '../utils/trace_query';
import { generateMemoryAnalysisReport } from './memory_analysis_report';
import { AnalysisTiming, finishAnalysis } from './analysis_run';
import { copyReportSourcePages } from './report_source_files';
import { combineSources, FrontendSourceResolver, PreparedFrontend } from './frontend_sources';
import { geckoDownloadFile } from './source_preparation';
import { checkBuildTrace } from './lynx_build_platform';

export function memoryReportPaths(output: string) {
  const resolved = path.resolve(output);
  const reportPath = /\.html?$/i.test(resolved) ? resolved : path.join(resolved, 'report.html');
  return {
    directory: path.dirname(reportPath),
    reportPath,
    dataPath: path.join(path.dirname(reportPath), 'analysis.json'),
  };
}

/** Additional JSON exports keep references relative to their own location. */
export function writeMemoryAnalysisData(result: MemoryAnalysisResult, output: string, baseDirectory: string) {
  const directory = path.dirname(path.resolve(output));
  const data = structuredClone(result);
  const relative = (file: string) => path.relative(directory, path.resolve(baseDirectory, file));
  if (data.artifacts) {
    data.artifacts.trace.file = relative(data.artifacts.trace.file);
    if (data.artifacts.sourceLinks)
      copyReportSourcePages(Object.values(data.artifacts.sourceLinks), baseDirectory, directory, true);
    if (data.artifacts.geckoDownloads) {
      for (const [key, file] of Object.entries(data.artifacts.geckoDownloads)) {
        data.artifacts.geckoDownloads[key] = relative(file);
      }
    }
  }
  for (const snapshot of data.snapshots) {
    if (snapshot.outputPath) snapshot.outputPath = relative(snapshot.outputPath);
  }
  for (const analysis of data.residualAnalyses) {
    if (analysis.reportPath) analysis.reportPath = relative(analysis.reportPath);
    if (analysis.evidencePath) analysis.evidencePath = relative(analysis.evidencePath);
    if (analysis.contextPath) analysis.contextPath = relative(analysis.contextPath);
  }
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(output, JSON.stringify(data, null, 2));
}

function packageGeckoDownloads(result: MemoryAnalysisResult, base: string, directory: string) {
  const saved = result.artifacts?.geckoDownloads;
  const downloads = new Map<string, string>();
  for (const release of result.sourcePreparation?.gecko?.resources ?? []) {
    if (release.state !== 'prepared' && release.state !== 'partial') continue;
    for (const artifact of release.artifacts ?? []) {
      const { sha256, sizeBytes, localFile } = artifact;
      delete artifact.localFile;
      const file = geckoDownloadFile(artifact);
      if (!file || downloads.has(file)) continue;
      const previousFile = saved?.[file];
      for (const input of [localFile, previousFile && path.resolve(base, previousFile)]) {
        if (!input || !path.isAbsolute(input)) continue;
        const stat = fs.statSync(input, { throwIfNoEntry: false });
        if (!stat?.isFile() || stat.size !== sizeBytes) continue;
        const bytes = fs.readFileSync(input);
        if (createHash('sha256').update(bytes).digest('hex') !== sha256) continue;
        const target = path.join(directory, file);
        if (path.resolve(input) !== target) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, bytes);
        }
        downloads.set(file, file);
        break;
      }
    }
  }
  return downloads.size ? Object.fromEntries(downloads) : undefined;
}

/** Make all inspection inputs portable. Paths in analysis.json are directory-relative. */
export async function generateMemoryAnalysisArtifacts(
  result: MemoryAnalysisResult,
  output: string,
  options: {
    tracePath?: string;
    baseDirectory?: string;
    residualResultsPath?: string;
    finishRun?: boolean;
    analysisModel?: string;
    timing?: AnalysisTiming;
    beforeRender?: () => void;
    endRender?: () => void;
    traceQuery?: TraceQuery;
    frontend?: PreparedFrontend;
    lynx?: PreparedFrontend;
  } = {},
) {
  const paths = memoryReportPaths(output);
  const base = options.baseDirectory ?? paths.directory;
  const loaded = options.traceQuery?.sourceTrace;
  const supplied =
    options.tracePath && options.tracePath !== loaded?.file
      ? await (options.traceQuery ?? new TraceQuery()).resolveTraceSource(options.tracePath)
      : loaded;
  const source = supplied?.file ?? (result.artifacts && path.resolve(base, result.artifacts.trace.file));
  if (!source || !fs.statSync(source).isFile()) {
    throw new Error(
      'A source Trace is required for a portable report. Use --path <trace> when importing legacy analysis JSON.',
    );
  }
  const bytes = fs.readFileSync(source);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  // A fresh manifest must match the actual Trace even for imports of legacy analysis JSON.
  if (options.lynx) checkBuildTrace(options.lynx.projects, sha256);
  if (result.artifacts && sha256 !== result.artifacts.trace.sha256) {
    throw new Error('Source Trace does not match the analysis Trace SHA-256.');
  }
  const assets = [path.resolve(__dirname, '../report-assets'), path.resolve(__dirname, 'report-assets')].find(
    (candidate) => fs.existsSync(path.join(candidate, 'viewer.js')),
  );
  if (!assets)
    throw new Error('Report viewer assets are missing. Run the trace-query build including build:report-viewer.');
  fs.mkdirSync(paths.directory, { recursive: true });
  const traceFile = 'trace' + (path.extname(source) || '.pftrace');
  const copy = (sourcePath: string, relativePath: string) => {
    const target = path.join(paths.directory, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (path.resolve(sourcePath) !== target) fs.copyFileSync(sourcePath, target);
    return relativePath;
  };
  copy(source, traceFile);
  fs.cpSync(assets, path.join(paths.directory, 'assets'), { recursive: true });
  const geckoDownloads = packageGeckoDownloads(result, base, paths.directory);
  const sourceLinks = result.artifacts?.sourceLinks;
  if (sourceLinks) copyReportSourcePages(Object.values(sourceLinks), base, paths.directory, true);
  const sourceUrl = supplied?.sourceUrl ?? result.artifacts?.trace.sourceUrl;
  result.artifacts = {
    trace: { file: traceFile, size: bytes.length, sha256, ...(sourceUrl ? { sourceUrl } : {}) },
    geckoDownloads,
    sourceLinks,
  };
  const embedded: MemoryReportSnapshotData = { snapshots: [], vms: result.vms };
  const sources = combineSources(options.frontend, options.lynx);
  const resolver =
    sources &&
    new FrontendSourceResolver(sources, path.join(os.tmpdir(), `lynx-source-location-cache-${sources.digest}.json`));
  if (sources) {
    result.frontendSources = {
      digest: sources.digest,
      warnings: sources.warnings,
      snapshots: {},
      projects: sources.projects.map(
        ({ id, root, origin, commit, artifactOrigin, lynx, abandoned, npmReleases, scriptPrefixes }) => ({
          id,
          root,
          origin,
          commit,
          artifactOrigin,
          lynx,
          abandoned,
          npmReleases,
          scriptPrefixes,
        }),
      ),
      artifacts: sources.artifacts.map(({ sources, intermediateMaps, stops: _stops, ...artifact }) => ({
        ...artifact,
        sourceFileCount: new Set(
          [sources, ...Object.values(intermediateMaps ?? {}).map((m) => m.sources)].flatMap((files) =>
            Object.values(files).map((s) => s.file),
          ),
        ).size,
      })),
    };
  }
  let ownedQuery: TraceQuery | undefined;
  try {
    for (const snapshot of result.snapshots) {
      const item: MemoryReportSnapshotData['snapshots'][number] = { ...snapshot };
      embedded.snapshots.push(item);
      if (snapshot.chunkCount === 0) {
        item.contentError =
          snapshot.integrity === 'metadata-only'
            ? 'Residual memory was cleared; this event has metadata only, with no heap graph.'
            : 'No snapshot content was captured in this trace.';
        continue;
      }
      const relativePath = `snapshots/${snapshot.sliceId}.heapsnapshot`;
      const sourcePath = snapshot.outputPath && path.resolve(base, snapshot.outputPath);
      if (sourcePath && snapshot.sha256 && fs.existsSync(sourcePath)) {
        const content = fs.readFileSync(sourcePath, 'utf8');
        if (createHash('sha256').update(content).digest('hex') !== snapshot.sha256) {
          throw new Error(`Snapshot SHA-256 mismatch: ${snapshot.snapshotId}`);
        }
        item.content = content;
        snapshot.outputPath = copy(sourcePath, relativePath);
      } else {
        // Reuse the analysis processor, or initialize lazily on a JSON rerender.
        if (!options.traceQuery && !ownedQuery) {
          ownedQuery = new TraceQuery();
          await ownedQuery.initProcessor(source);
        }
        let extracted;
        try {
          extracted = await extractMemorySnapshot(
            options.traceQuery ?? ownedQuery!,
            snapshot.snapshotId,
            path.join(paths.directory, relativePath),
          );
        } catch (error) {
          item.contentError = String(error instanceof Error ? error.message : error);
          snapshot.outputPath = undefined;
          continue;
        }
        if (snapshot.sha256 && extracted.sha256 !== snapshot.sha256) {
          throw new Error(`Snapshot SHA-256 mismatch: ${snapshot.snapshotId}`);
        }
        item.content = fs.readFileSync(extracted.outputPath, 'utf8');
        snapshot.outputPath = relativePath;
      }
      // Preserve analysis metadata and evidence digests. Packaging is not a new
      // residual analysis, even when a previously absent heap file is recovered.
      item.outputPath = snapshot.outputPath;
      const contentHash = createHash('sha256').update(item.content!).digest('hex');
      if (resolver) {
        const bind = () =>
          resolver.snapshot(
            item.content!,
            snapshot.identityError ? undefined : snapshot.instanceId,
            sha256,
            result.sourcePreparation?.frontend?.binding?.unboundScripts,
          );
        item.sourceLocations = options.timing
          ? options.timing.measure(
              `JS/SourceMap · instance ${snapshot.instanceId ?? '?'} · slice ${snapshot.sliceId}`,
              bind,
            )
          : bind();
        result.frontendSources!.snapshots[snapshot.snapshotId] = {
          sha256: contentHash,
          locations: item.sourceLocations,
        };
      } else {
        const saved = result.frontendSources?.snapshots[snapshot.snapshotId];
        if (saved?.sha256 === contentHash) item.sourceLocations = saved.locations;
        else if (saved) delete result.frontendSources!.snapshots[snapshot.snapshotId];
      }
    }
  } finally {
    await ownedQuery?.destroyProcessor();
  }
  resolver?.save();
  for (const analysis of result.residualAnalyses) {
    if (analysis.analyzerContext) {
      analysis.contextPath = `snapshots/${analysis.reportAnchor}.context.json`;
      fs.mkdirSync(path.join(paths.directory, 'snapshots'), { recursive: true });
      fs.writeFileSync(
        path.join(paths.directory, analysis.contextPath),
        JSON.stringify(analysis.analyzerContext, null, 2),
      );
    }
    if (analysis.reportPath) {
      const original = path.resolve(base, analysis.reportPath);
      if (path.dirname(original) !== paths.directory) {
        const html = analysis.reportHtml ?? fs.readFileSync(original, 'utf8');
        const links = Array.from(
          html.matchAll(/(?:href=|"url":)"(report-sources\/[a-f0-9]{64}\.html)(?:#L[1-9]\d*)?"/g),
          (m) => m[1],
        );
        copyReportSourcePages(links, path.dirname(original), paths.directory);
      }
    }
    if (analysis.reportHtml) {
      analysis.reportPath = `instance-${analysis.instanceId}.html`;
      fs.writeFileSync(path.join(paths.directory, analysis.reportPath), analysis.reportHtml);
      // Large exhaustive allocation reports must not be duplicated in the
      // parent HTML or analysis JSON; load the portable child file on demand.
      analysis.reportHtml = undefined;
    } else if (analysis.reportPath) {
      analysis.reportPath = copy(path.resolve(base, analysis.reportPath), `instance-${analysis.instanceId}.html`);
    }
    if (analysis.evidencePath) {
      const evidence = JSON.parse(fs.readFileSync(path.resolve(base, analysis.evidencePath), 'utf8'));
      for (const snapshot of evidence.snapshots ?? []) {
        const metadata = result.snapshots.find((item) => item.sha256 === snapshot.sha256 && item.outputPath);
        if (metadata) snapshot.file = metadata.outputPath;
      }
      analysis.evidencePath = `instance-${analysis.instanceId}-evidence.json`;
      fs.writeFileSync(path.join(paths.directory, analysis.evidencePath), JSON.stringify(evidence, null, 2));
    }
  }
  const manifestPath = options.residualResultsPath ?? path.join(base, 'residual-results.json');
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    for (const page of manifest.pages) {
      const analysis = result.residualAnalyses.find((item) => item.id === page.analysisId);
      if (analysis) {
        page.evidencePath = analysis.evidencePath;
        page.reportPath = analysis.reportPath;
      }
    }
    fs.writeFileSync(path.join(paths.directory, 'residual-results.json'), JSON.stringify(manifest, null, 2));
  }
  options.beforeRender?.();
  generateMemoryAnalysisReport(result, paths.reportPath, embedded, () => {
    options.endRender?.();
    if (options.timing && result.analysisRun && !result.analysisRun.completedAt)
      result.analysisRun.steps = options.timing.snapshot();
    if (options.finishRun) finishAnalysis(result, options.analysisModel);
  });
  fs.writeFileSync(paths.dataPath, JSON.stringify(result, null, 2));
  return paths;
}
