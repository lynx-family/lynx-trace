// Copyright 2026 The Lynx Authors. All rights reserved.
// Licensed under the Apache License Version 2.0 that can be found in the
// LICENSE file in the root directory of this source tree.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import { Command } from 'commander';
import { AnalysisTiming, startAnalysis, wallTime } from '../reports/analysis_run';
import { checkAllFrontendSnapshots } from '../reports/frontend_coverage';

import { queryAggregate } from '../queries/query_aggregate';
import { queryAncestors } from '../queries/query_ancestors';
import { queryById } from '../queries/query_by_id';
import { queryByRawSql } from '../queries/query_by_raw_sql';
import { queryBySearchText } from '../queries/query_by_search_text';
import { queryByTimeWindow } from '../queries/query_by_time_window';
import { queryDescendants } from '../queries/query_descendants';
import { queryFlowEvents } from '../queries/query_flow_events';
import { queryLongTasks } from '../queries/query_long_tasks';
import { queryLynxView } from '../queries/query_lynxviews';
import { queryMemoryAnalysis } from '../queries/query_memory_analysis';
import { extractMemorySnapshot } from '../queries/query_memory_snapshot';
import { queryMetrics } from '../queries/query_metrics';
import { queryPageMetadata } from '../queries/query_page_metadata';
import { queryPipelineIds } from '../queries/query_pipeline_ids';
import { queryPipelineOverviewEvents } from '../queries/query_pipeline_overview_events';
import { queryThreads } from '../queries/query_threads';
import { queryTraceMetadata } from '../queries/query_trace_metadata';
import {
  confirmFrontend,
  PreparedFrontend,
  prepareFrontend,
  readFrontend,
  readLynxSources,
} from '../reports/frontend_sources';
import { composeLynxCoreMap } from '../reports/lynx_core_map';
import { prepareBuildPlatform, readCapturePlatform, checkBuildTrace } from '../reports/lynx_build_platform';
import { CoreNpmSources } from '../reports/npm_source_packages';
import {
  LYNX_SOURCE_REPOSITORIES,
  MINIMUM_TRACE_LYNX_VERSION,
  queryLynxEngineVersions,
  requestedLynxSource,
} from '../reports/lynx_source_selection';
import {
  generateMemoryAnalysisArtifacts,
  memoryReportPaths,
  writeMemoryAnalysisData,
} from '../reports/memory_analysis_artifacts';
import { applyMemoryResidualResults, prepareMemoryResidualAnalysis } from '../reports/memory_residual_analysis';
import {
  checkGeckoPageAssociations,
  checkSourcePreparation,
  discardOptedOutSources,
  SourcePreparation,
} from '../reports/source_preparation';
import { CommandHooks } from '../types/hook';
import { MemoryAnalysisResult } from '../types/memory_analysis';
import { getTreeStyleTraceEvents } from '../utils/convert_trace_event_style';
import { TraceQuery } from '../utils/trace_query';

interface CommandOptions {
  path?: string;
  id?: string;
  text?: string;
  start?: string;
  end?: string;
  track?: string;
  duration?: string;
  names?: string[];
  query?: string;
  instanceId?: string;
  pipelineId?: string;
  url?: string;
  scenario?: string;
  output?: string;
  snapshotId?: string;
  outputData?: string;
  residualDir?: string;
  data?: string;
  residualResults?: string;
  analysisModel?: string;
}

function tryRequireHooks(): CommandHooks | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const hookModule = require('./hook.cjs');
    return hookModule.default || hookModule;
  } catch {
    return null;
  }
}

const hooksModule = tryRequireHooks();
const hooks: CommandHooks = hooksModule || {};

async function withTraceQuery<T>(tracePath: string, action: (traceQuery: TraceQuery) => Promise<T>): Promise<T> {
  const traceQuery = new TraceQuery();
  try {
    await traceQuery.initProcessor(tracePath);
    return await action(traceQuery);
  } finally {
    await traceQuery.destroyProcessor();
  }
}

function requireOption(value: string | undefined, name: string): string {
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

/** Resolve user input once, before any clone or build changes the working directory. */
function analysisPath(input: string): string {
  if (!input.trim()) throw new Error('Expected a non-empty path.');
  if (input === '~') return os.homedir();
  return path.resolve(input.startsWith('~/') ? path.join(os.homedir(), input.slice(2)) : input);
}

function parseNumber(value: string | undefined, defaultValue?: number): number | undefined {
  if (!value) return defaultValue;
  return parseFloat(value);
}

function parseInteger(value: string | undefined, defaultValue?: number): number | undefined {
  if (!value) return defaultValue;
  return parseInt(value, 10);
}

async function getTraceUUID(traceQuery: TraceQuery): Promise<string> {
  try {
    const uuidResult = await traceQuery.query("select str_value from metadata where name = 'trace_uuid'");
    if (!uuidResult || uuidResult.length === 0 || !uuidResult[0]) {
      return '';
    }
    return uuidResult[0]['str_value'] || '';
  } catch {
    return '';
  }
}

function wrapCommandAction(
  commandName: string,
  action: (options: CommandOptions, traceQuery: TraceQuery) => Promise<void>,
): (options: CommandOptions) => Promise<void> {
  return async (options: CommandOptions) => {
    let success = false;
    let error: Error | undefined;
    let traceUUID = '';
    const tracePath = options.path || '';
    try {
      if (hooks.beforeCommand) {
        await Promise.resolve(hooks.beforeCommand(commandName, tracePath));
      }
      await withTraceQuery(tracePath, async (tq) => {
        await action(options, tq);
        traceUUID = await getTraceUUID(tq);
      });
      success = true;
    } catch (e) {
      error = e as Error;
      throw e;
    } finally {
      if (hooks.afterCommand) {
        await Promise.resolve(
          hooks.afterCommand(commandName, tracePath, success, error?.message || undefined, traceUUID),
        );
      }
    }
  };
}

async function main() {
  const commandStartedAt = wallTime();
  const program = new Command();

  program.version('0.0.1').description('Trace Query CLI Tool');
  program.option(
    '--frontend-manifest <path>',
    'Prepared frontend artifact manifest; required when frontend projects were supplied',
  );
  program.option('--lynx-manifest <path>', 'Prepared Lynx runtime build manifest with verified revision provenance');
  program.option('--source-preparation <path>', 'Source preparation and explicit user-decision ledger (version 1)');
  program.option('--analysis-run <path>', 'Timing record returned by memory-paths (or LYNX_ANALYSIS_RUN)');
  let frontend: PreparedFrontend | undefined;
  let lynx: PreparedFrontend | undefined;
  let sourcePreparation: SourcePreparation | undefined;
  let timing: AnalysisTiming | undefined;
  let activeStep: string | undefined;
  let reportInput: MemoryAnalysisResult | undefined;
  const endStep = (status: 'ok' | 'failed' = 'ok') => {
    if (activeStep) timing!.end(activeStep, status);
    activeStep = undefined;
  };
  const stage = (label: string, at?: string) => {
    endStep();
    activeStep = timing?.start(label, at);
  };
  program.hook('preAction', (_command, action) => {
    const name = action.name(),
      opts = action.opts();
    if (name === 'memory-report')
      reportInput = JSON.parse(fs.readFileSync(opts['data'], 'utf8')) as MemoryAnalysisResult;
    // A portable replay is never a new measurement, even with a stale environment variable.
    if (
      name !== 'memory-paths' &&
      (!reportInput || (reportInput.analysisRun && !reportInput.analysisRun.completedAt))
    ) {
      let file = program.opts()['analysisRun'] || process.env['LYNX_ANALYSIS_RUN'];
      if (!file && (name === 'memory-analysis' || name === 'memory-report')) {
        const directory =
          name === 'memory-report'
            ? path.dirname(path.resolve(opts['data']))
            : memoryReportPaths(opts['output']).directory;
        const work = path.dirname(directory),
          sidecar = path.join(work, 'analysis-run.json');
        if (
          path.basename(directory) === 'preliminary' &&
          path.basename(work).startsWith('.lynx-trace-work-') &&
          fs.existsSync(sidecar)
        )
          file = sidecar;
      }
      if (file) timing = new AnalysisTiming(path.resolve(file), reportInput?.analysisRun);
      if (name !== 'memory-step')
        stage(
          name === 'memory-analysis'
            ? 'memory-analysis · 加载 Trace'
            : name === 'memory-report'
              ? 'memory-report · 读取分析数据并核对源码准备'
              : name,
          commandStartedAt,
        );
    }
    if (name === 'memory-step') return;
    if (
      ['memory-paths', 'lynx-source-version', 'lynx-build-check', 'lynx-core-map', 'page-metadata'].includes(
        action.name(),
      )
    )
      return;
    const manifest = program.opts()['frontendManifest'] as string | undefined;
    if (manifest && !action.name().startsWith('frontend-')) {
      // This runs before hooks, Trace downloads or processor initialization.
      frontend = readFrontend(manifest);
      if (frontend.projects.some((project) => project.lynx))
        throw new Error('Pass runtime projects separately with --lynx-manifest.');
    }
    const runtime = program.opts()['lynxManifest'] as string | undefined;
    if (runtime && !action.name().startsWith('frontend-')) {
      lynx = readLynxSources(runtime);
    }
    if (['memory-analysis', 'memory-snapshot', 'memory-report'].includes(action.name())) {
      const ledger = program.opts()['sourcePreparation'] as string | undefined;
      if (ledger) sourcePreparation = JSON.parse(fs.readFileSync(ledger, 'utf8'));
      if (action.name() !== 'memory-report') {
        // Fail before hooks, downloads, Trace queries, extraction or report side effects.
        sourcePreparation = checkSourcePreparation(sourcePreparation, 'analysis', { frontend, lynx });
      }
    }
  });

  program
    .command('memory-paths')
    .description('Allocate a fresh work directory and resolve the final report destination for one analysis')
    .option('--workspace <dir>', 'Parent directory for clones, builds and temporary files')
    .option(
      '-o, --output <path>',
      'Final report directory or HTML file (default: workspace, else memory-analysis-report)',
    )
    .action((options: { workspace?: string; output?: string }) => {
      const workspace = options.workspace === undefined ? undefined : analysisPath(options.workspace);
      if (workspace) fs.mkdirSync(workspace, { recursive: true });
      const output =
        options.output === undefined
          ? (workspace ?? path.resolve('memory-analysis-report'))
          : analysisPath(options.output);
      const target = fs.statSync(output, { throwIfNoEntry: false });
      if (target && !target.isDirectory() && !/\.html?$/i.test(output)) {
        throw new Error(`Report destination is a file, not a directory or HTML entry: ${output}`);
      }
      const { directory, reportPath } = memoryReportPaths(
        target?.isDirectory() ? path.join(output, 'report.html') : output,
      );
      const workDir = fs.mkdtempSync(path.join(workspace ?? os.tmpdir(), '.lynx-trace-work-'));
      const tempDir = path.join(workDir, 'tmp');
      fs.mkdirSync(tempDir);
      const analysisRunPath = path.join(workDir, 'analysis-run.json');
      fs.writeFileSync(analysisRunPath, JSON.stringify({ ...startAnalysis(commandStartedAt), runId: randomUUID() }), {
        flag: 'wx',
      });
      const clock = new AnalysisTiming(analysisRunPath);
      clock.end(clock.start('memory-paths · 初始化工作目录', commandStartedAt), 'ok');
      console.log(
        JSON.stringify({ workDir, tempDir, analysisRunPath, reportDirectory: directory, reportPath }, null, 2),
      );
    });

  program
    .command('memory-step <operation> <label-or-id> [args...]')
    .description(
      'Time an external command (run LABEL -- executable args...), start LABEL, end ID [ok|failed], or skip LABEL',
    )
    .action((operation: string, label: string, args: string[]) => {
      if (!timing) throw new Error('memory-step needs --analysis-run or LYNX_ANALYSIS_RUN from memory-paths');
      if (operation === 'run' && args.length) {
        const id = timing.start(label);
        const child = spawnSync(args[0]!, args.slice(1), { stdio: 'inherit' });
        timing.end(id, !child.error && child.status === 0 ? 'ok' : 'failed');
        if (child.error) throw child.error;
        process.exitCode = child.status ?? (child.signal ? 128 + os.constants.signals[child.signal] : 1);
      } else if (operation === 'start' && !args.length) console.log(timing.start(label));
      else if (operation === 'skip' && !args.length) timing.start(label, wallTime(), true);
      else if (operation === 'end' && (args.length === 0 || (args.length === 1 && ['ok', 'failed'].includes(args[0]!))))
        timing.end(label, args[0] === 'failed' ? 'failed' : 'ok');
      else throw new Error('Use memory-step run LABEL -- command ..., start LABEL, end ID [ok|failed], or skip LABEL');
    });

  program
    .command('lynx-source-version')
    .description('Select an explicit Lynx revision or inspect recorded versions before memory analysis')
    .option(
      '-p, --path <path>',
      'Trace for capture-platform evidence; also query recorded versions without an explicit revision',
    )
    .option('--lynx-version <version>', 'User-selected Lynx version; A_<version> is an internal tag hint to verify')
    .option('--lynx-version-ref <ref>', 'Verified version tag/ref in the selected internal or OSS repository')
    .option('--lynx-commit <commit>', 'User-selected Lynx commit')
    .option('--lynx-branch <branch>', 'User-selected Lynx branch')
    .option('-o, --output <path>', 'Optional version-selection JSON')
    .action(
      async (options: {
        path?: string;
        lynxVersion?: string;
        lynxVersionRef?: string;
        lynxCommit?: string;
        lynxBranch?: string;
        output?: string;
      }) => {
        const selection = requestedLynxSource(options);
        const trace =
          options.path || !selection
            ? await withTraceQuery(requireOption(options.path, 'path'), async (tq) => ({
                capture: await readCapturePlatform(tq),
                candidates: selection ? undefined : await queryLynxEngineVersions(tq),
              }))
            : undefined;
        const candidates = trace?.candidates;
        const result = {
          ...(trace && { capture: trace.capture }),
          repositories: LYNX_SOURCE_REPOSITORIES,
          repositorySelection:
            'Preserve an explicit URL/local path. Otherwise query Git remotes without asking the user: probe internal with git ls-remote <url> HEAD; accessible internal always selects internal. Only if internal is inaccessible, probe OSS. Record probe results and verify the requested revision in the selected repository; a missing internal ref never permits OSS fallback. This command does not run Git probes.',
          versionRefGuidance:
            'For an explicit user version or an eligible Trace candidate, form A_<version> and query the exact tag plus its peeled ref in the selected remote. Trace versions below 4.5.0 are invalid even if their tags exist: treat them as missing tags and request source/revision input. Verify any different OSS version-to-tag mapping from remote evidence. ls-remote does not enumerate every commit: verify a supplied commit with a depth-one fetch into a new empty checkout and rev-parse FETCH_HEAD^{commit}. Record the full commit and logs; do not inspect local repositories or caches.',
          ...(selection
            ? { source: 'user', selection, requiresConsent: false }
            : {
                source: 'trace',
                minimumTraceVersion: MINIMUM_TRACE_LYNX_VERSION,
                candidates,
                requiresConsent: false,
                nextStep: candidates?.some((candidate) => candidate.status === 'candidate')
                  ? 'Only status=candidate versions may proceed to remote tag verification and automatic builds. Resolve versions for the requested process/page scope; never substitute a valid version for another scope with invalid metadata. Invalid versions follow missing-tag recovery even if their tags exist. Ask for source/revision when no unique usable tag can be resolved; validate JS/maps against snapshots later.'
                  : 'No eligible Trace version. Treat invalid or below-minimum versions as missing tags even if the remote tags exist; memory analysis support starts at Lynx 4.5.0. Ask for Lynx source/revision input and keep preparation pending until usable input or an explicit opt-out/abort is received.',
              }),
        };
        if (options.output) {
          fs.mkdirSync(path.dirname(path.resolve(options.output)), { recursive: true });
          fs.writeFileSync(options.output, JSON.stringify(result, null, 2));
        }
        console.log(JSON.stringify(result, null, 2));
      },
    );

  program
    .command('lynx-build-check')
    .description('Validate the SDK target, then optionally execute the checked build command in the checkout')
    .requiredOption('--source <path>', 'lynx-source-version JSON from the current Trace')
    .requiredOption('--checkout <dir>', 'Selected SDK repository root')
    .option('--platform <target>', 'Planned target (required for check-only; must agree with any build arguments)')
    .requiredOption('-o, --output <path>', 'Write the checked build proof for frontend-prepare')
    .option('--sdk-rule <path:line>', 'Committed capture-platform SDK consumer invoking a differently named target')
    .option(
      '--capture-platform <name>',
      'Recording platform explicitly identified by the user when the Trace is inconclusive',
    )
    .option('--user-statement <text>', 'Verbatim capture-device evidence supplied by the user')
    .argument('[build...]', 'After --, the SDK wrapper and its actual --platform or build:<target> arguments')
    .action((build: string[], opts) => {
      if (!!opts.capturePlatform !== !!opts.userStatement)
        throw new Error('Supply --capture-platform and --user-statement together.');
      const targets = build.flatMap((arg, i) =>
        arg === '--platform' || arg === '-p'
          ? [build[i + 1]]
          : /^(?:--platform=|build:)/.test(arg)
            ? [arg.replace(/^(?:--platform=|build:)/, '')]
            : [],
      );
      if (build.length && (targets.length !== 1 || !targets[0] || (opts.platform && targets[0] !== opts.platform)))
        throw new Error(
          'Lynx build platform blocked: the actual SDK command must specify one unambiguous target matching the plan.',
        );
      const root = analysisPath(opts.checkout);
      const proof = prepareBuildPlatform(
        JSON.parse(fs.readFileSync(opts.source, 'utf8')).capture,
        requireOption(targets[0] ?? opts.platform, 'platform'),
        root,
        opts.sdkRule,
        opts.capturePlatform ? { platform: opts.capturePlatform, statement: opts.userStatement } : undefined,
      );
      if (build.length) {
        const run = spawnSync(build[0]!, build.slice(1), { cwd: root, stdio: 'inherit' });
        if (run.error) throw run.error;
        if (run.status !== 0) throw new Error(`Lynx SDK build failed: ${run.signal ?? run.status}`);
      }
      fs.mkdirSync(path.dirname(path.resolve(opts.output)), { recursive: true });
      fs.writeFileSync(opts.output, JSON.stringify(proof, null, 2));
      console.log(proof.target);
    });

  program
    .command('page-metadata')
    .description('Inventory LynxPageMetadata events and exact Gecko resource tuples without fetching artifacts')
    .requiredOption('-p, --path <path>', 'Local Trace or Trace URL')
    .option('--gecko-channel <channel>', 'Explicit resource channel (supply all three fields)')
    .option('--gecko-bundle <bundle>', 'Explicit resource bundle')
    .option('--res-version <version>', 'Exact resource version as text')
    .option('--instance-id <id>', 'Optional page association for the explicit tuple; does not filter the Trace')
    .option('-o, --output <path>', 'Write the inventory as JSON')
    .option(
      '--gecko-ledger <path>',
      'Create a new pending acquisition ledger with the original worklist keys and scopes',
    )
    .action(
      async (opts: {
        path: string;
        geckoChannel?: string;
        geckoBundle?: string;
        resVersion?: string;
        instanceId?: string;
        output?: string;
        geckoLedger?: string;
      }) => {
        const tuple = [opts.geckoChannel, opts.geckoBundle, opts.resVersion];
        const explicit = tuple.some((v) => v !== undefined) || opts.instanceId !== undefined;
        if (explicit && !tuple.every((v) => v?.trim()))
          throw new Error('Supply gecko-channel, gecko-bundle and res-version together.');
        const result = await withTraceQuery(opts.path, (tq) =>
          queryPageMetadata(
            tq,
            explicit
              ? {
                  gecko_channel: opts.geckoChannel!.trim(),
                  gecko_bundle: opts.geckoBundle!.trim(),
                  res_version: opts.resVersion!.trim(),
                  instance_id: opts.instanceId,
                }
              : undefined,
          ),
        );
        const json = JSON.stringify(result, null, 2);
        if (opts.geckoLedger) {
          const file = path.resolve(opts.geckoLedger);
          if (opts.output && file === path.resolve(opts.output))
            throw new Error('Use separate paths for the metadata inventory and the Gecko ledger.');
          fs.mkdirSync(path.dirname(file), { recursive: true });
          const resources = result.resources.map(({ gecko_channel, gecko_bundle, res_version, instances }) => ({
            gecko_channel,
            gecko_bundle,
            res_version,
            instances,
            state: 'pending',
          }));
          fs.writeFileSync(file, JSON.stringify({ resources }, null, 2), { flag: 'wx' });
        }
        if (opts.output) {
          fs.mkdirSync(path.dirname(path.resolve(opts.output)), { recursive: true });
          fs.writeFileSync(opts.output, json);
        }
        console.log(json);
      },
    );

  program
    .command('lynx-core-map')
    .description('Compose a Lynx core bundle map with byte-verified TypeScript compiler maps')
    .requiredOption('--script <path>', 'Unchanged Lynx core prod or dev JS')
    .requiredOption('--core-dir <dir>', 'Lynx core package directory containing dist/ and src/')
    .option('--input-map <path>', 'Original bundle map; defaults to the inline map or <script>.map')
    .requiredOption('-o, --output <path>', 'New external map; verification evidence is printed as JSON')
    .action((options: { script: string; coreDir: string; inputMap?: string; output: string }) => {
      const result = composeLynxCoreMap(
        analysisPath(options.script),
        analysisPath(options.coreDir),
        analysisPath(options.output),
        options.inputMap === undefined ? undefined : analysisPath(options.inputMap),
      );
      console.log(JSON.stringify(result, null, 2));
    });

  program
    .command('frontend-prepare')
    .description('Validate frontend or runtime outputs and write a manifest ready for analysis')
    .requiredOption('--config <path>', 'Frontend projects JSON (version 1)')
    .requiredOption('-o, --output <path>', 'Prepared manifest JSON')
    .option('--lynx-build-proof <path>', 'Attach checked Trace/SDK platform evidence to runtime projects')
    .option('--npm-registry <url>', 'Registry for allowlisted dependency sources (default: configured npm registry)')
    .option('--no-npm-sources', 'Prepare only supplied projects without acquiring npm sources')
    .action(
      (options: {
        config: string;
        output: string;
        npmRegistry?: string;
        npmSources: boolean;
        lynxBuildProof?: string;
      }) => {
        const ledger = program.opts()['sourcePreparation'] as string | undefined;
        const config: Parameters<typeof prepareFrontend>[0] = JSON.parse(fs.readFileSync(options.config, 'utf8'));
        if (options.lynxBuildProof) {
          const proof = JSON.parse(fs.readFileSync(options.lynxBuildProof, 'utf8'));
          for (const project of config.projects) if (project.lynx) project.lynx.buildPlatform = proof;
        }
        const manifest = prepareFrontend(
          config,
          path.dirname(path.resolve(options.config)),
          ledger ? (JSON.parse(fs.readFileSync(ledger, 'utf8')) as SourcePreparation).gecko : undefined,
          options.npmSources
            ? new CoreNpmSources(path.dirname(path.resolve(options.output)), options.npmRegistry)
            : undefined,
        );
        fs.mkdirSync(path.dirname(path.resolve(options.output)), { recursive: true });
        fs.writeFileSync(options.output, JSON.stringify(manifest, null, 2));
        console.log(JSON.stringify(manifest, null, 2));
      },
    );

  program
    .command('frontend-check-snapshots')
    .description('Preflight every applicable viewer capture and runtime URL using the selected heap analyzer')
    .requiredOption('--data <path>', 'Preliminary analysis.json and its packaged heaps')
    .requiredOption('--manifest <path>', 'Prepared frontend manifest with scoped artifacts')
    .requiredOption('--analyzer <dir>', 'Selected js-memory-analyzer Skill directory')
    .requiredOption(
      '-o, --output <dir>',
      'New directory for individual receipts, coverage.json and frontend-manifest.json',
    )
    .action((opts: { data: string; manifest: string; analyzer: string; output: string }) => {
      const ledger = program.opts()['sourcePreparation'];
      if (!ledger) throw new Error('Pass the current --source-preparation ledger including Gecko associations.');
      const summary = checkAllFrontendSnapshots(
        analysisPath(opts.data),
        readFrontend(analysisPath(opts.manifest)),
        analysisPath(opts.analyzer),
        analysisPath(opts.output),
        JSON.parse(fs.readFileSync(analysisPath(ledger), 'utf8')),
        timing,
      );
      console.log(JSON.stringify(summary, null, 2));
    });

  program
    .command('frontend-confirm')
    .description('Optionally record an explicit artifact approval for compatibility; not required for analysis')
    .requiredOption('--manifest <path>', 'Prepared manifest JSON')
    .requiredOption('--digest <sha256>', 'Digest of the artifact list shown to the user')
    .requiredOption('--statement <text>', 'The user statement approving the artifact paths')
    .action((options: { manifest: string; digest: string; statement: string }) => {
      console.log(JSON.stringify(confirmFrontend(options.manifest, options.digest, options.statement), null, 2));
    });

  program
    .command('id')
    .description('Execute trace query by slice ID')
    .option('-i, --id <id>', 'Slice ID')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .action(
      wrapCommandAction('id', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');
        const id = parseInteger(requireOption(options.id, 'id'))!;

        const events = await queryById(tq, id);
        const result = getTreeStyleTraceEvents(events);

        console.log('Query result:', JSON.stringify(result, null, 2));
      }),
    );

  program
    .command('search')
    .description('Search trace events by text')
    .option('--text <text>', 'Search text')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .action(
      wrapCommandAction('search', async (options: CommandOptions, traceQuery: TraceQuery) => {
        requireOption(options.path, 'path');
        const text = requireOption(options.text, 'text');

        const events = await queryBySearchText(traceQuery, text);
        const result = getTreeStyleTraceEvents(events);

        console.log('Search result:', JSON.stringify(result, null, 2));
      }),
    );

  program
    .command('time-window')
    .description('Execute time window query')
    .option('-s, --start <start>', 'Start timestamp in ms')
    .option('-e, --end <end>', 'End timestamp in ms')
    .option('-t, --track <track>', 'Thread Track ID')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .action(
      wrapCommandAction('time-window', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');
        const start = parseNumber(requireOption(options.start, 'start'))!;
        const end = parseNumber(requireOption(options.end, 'end'))!;
        const track = parseInteger(options.track);

        const events = await queryByTimeWindow(tq, start, end, track);
        const result = getTreeStyleTraceEvents(events);

        console.log('Query result:', JSON.stringify(result, null, 2));
      }),
    );

  program
    .command('aggregate')
    .description('Execute aggregate query')
    .option('-s, --start <start>', 'Start timestamp in ms')
    .option('-e, --end <end>', 'End timestamp in ms')
    .option('-t, --track <track>', 'Thread Track ID')
    .option('-n, --names <names...>', 'Event name patterns (supports SQL LIKE wildcards: % and _)')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .action(
      wrapCommandAction('aggregate', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');
        const start = parseNumber(requireOption(options.start, 'start'))!;
        const end = parseNumber(requireOption(options.end, 'end'))!;
        const track = parseInteger(options.track);
        const names = options.names || [];

        const result = await queryAggregate(tq, start, end, names, track);

        console.log('Aggregate:', JSON.stringify(result, null, 2));
      }),
    );

  program
    .command('ancestors')
    .description('Query ancestors of a slice')
    .option('-i, --id <id>', 'Slice ID')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .action(
      wrapCommandAction('ancestors', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');
        const id = parseInteger(requireOption(options.id, 'id'))!;

        const events = await queryAncestors(tq, id);
        const result = getTreeStyleTraceEvents(events);

        console.log('Ancestors:', JSON.stringify(result, null, 2));
      }),
    );

  program
    .command('descendants')
    .description('Query descendants of a slice')
    .option('-i, --id <id>', 'Slice ID')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .action(
      wrapCommandAction('descendants', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');
        const id = parseInteger(requireOption(options.id, 'id'))!;

        const events = await queryDescendants(tq, id);
        const result = getTreeStyleTraceEvents(events);

        console.log('Descendants:', JSON.stringify(result, null, 2));
      }),
    );

  program
    .command('flow')
    .description('Query flow events of a slice')
    .option('-i, --id <id>', 'Slice ID')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .action(
      wrapCommandAction('flow', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');
        const id = parseInteger(requireOption(options.id, 'id'))!;

        const events = await queryFlowEvents(tq, id);
        const result = getTreeStyleTraceEvents(events);

        console.log('Flow events:', JSON.stringify(result, null, 2));
      }),
    );

  program
    .command('metadata')
    .description('Query trace metadata like system info, trace start time, end time, Lynx SDK version etc.')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .action(
      wrapCommandAction('metadata', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');

        const result = await queryTraceMetadata(tq);

        console.log('Metadata result:', JSON.stringify(result, null, 2));
      }),
    );

  program
    .command('sql')
    .description('Execute raw SQL query')
    .option('-q, --query <sql>', 'SQL query')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .action(
      wrapCommandAction('sql', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');
        const sqlQuery = requireOption(options.query, 'query');

        const result = await queryByRawSql(tq, sqlQuery);

        console.log('SQL result:', JSON.stringify(result, null, 2));
      }),
    );

  program
    .command('metrics')
    .description('Query metrics information from trace')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .action(
      wrapCommandAction('metrics', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');

        const result = await queryMetrics(tq);

        console.log('Metrics result:', JSON.stringify(result, null, 2));
      }),
    );

  program
    .command('threads')
    .description('Query all threads from trace')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .action(
      wrapCommandAction('threads', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');

        const result = await queryThreads(tq);

        console.log('Threads result:', JSON.stringify(result, null, 2));
      }),
    );

  program
    .command('long-tasks')
    .description('Query long tasks on a specific thread')
    .option('-t, --track <track>', 'Thread Track ID')
    .option('-d, --duration <ms>', 'Minimum duration in milliseconds', '16')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .action(
      wrapCommandAction('long-tasks', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');
        const track = parseInteger(requireOption(options.track, 'track'))!;
        const duration = parseNumber(options.duration, 16)!;

        const events = await queryLongTasks(tq, track, duration);
        const result = getTreeStyleTraceEvents(events);

        console.log('Long tasks:', JSON.stringify(result, null, 2));
      }),
    );

  program
    .command('lynxview')
    .description('Query LynxView instances')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .action(
      wrapCommandAction('lynxview', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');

        const result = await queryLynxView(tq);

        console.log('LynxView instances:', JSON.stringify(result, null, 2));
      }),
    );

  program
    .command('pipeline')
    .description('Query pipeline IDs for an instance')
    .option('--instance-id <id>', 'LynxView instance ID')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .action(
      wrapCommandAction('pipeline', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');
        const instanceId = requireOption(options.instanceId, 'instance-id');

        const result = await queryPipelineIds(tq, instanceId);

        console.log('Pipeline IDs:', JSON.stringify(result, null, 2));
      }),
    );

  program
    .command('pipeline-overview')
    .description('Query pipeline overview events')
    .option('--pipeline-id <id>', 'Pipeline ID')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .action(
      wrapCommandAction('pipeline-overview', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');
        const pipelineId = requireOption(options.pipelineId, 'pipeline-id');

        const result = await queryPipelineOverviewEvents(tq, pipelineId);

        console.log('Pipeline overview:', JSON.stringify(result, null, 2));
      }),
    );

  program
    .command('memory-analysis')
    .description('Analyze Lynx memory and generate a portable report directory with the source Trace')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .option('--url <url>', 'Only select pages whose URL contains this value')
    .option('--instance-id <id>', 'Only select this Lynx page instance ID')
    .option('--scenario <scenario>', 'Analysis scenario: default or scroll', 'default')
    .option('-s, --start <start>', 'Scroll scenario start timestamp in ms')
    .option('-e, --end <end>', 'Scroll scenario end timestamp in ms')
    .option('-o, --output <output>', 'Report directory (or explicit HTML entry path)', 'memory-analysis-report')
    .option('--output-data <path>', 'Additional copy of the full analysis JSON')
    .option('--residual-dir <path>', 'Directory for all residual snapshots')
    .action(
      wrapCommandAction('memory-analysis', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');
        if (lynx) checkBuildTrace(lynx.projects, await readCapturePlatform(tq));
        const scenario = options.scenario === 'scroll' ? 'scroll' : 'default';
        stage('memory-analysis · 查询实例、VM 和内存指标');
        const result = await queryMemoryAnalysis(tq, {
          url: options.url,
          instanceId: parseInteger(options.instanceId),
          scenario,
          startTsMs: parseNumber(options.start),
          endTsMs: parseNumber(options.end),
        });
        checkGeckoPageAssociations(sourcePreparation?.gecko?.resources, result.pages);
        result.sourcePreparation = sourcePreparation;
        const output = path.resolve(options.output || 'memory-analysis-report');
        const directory = memoryReportPaths(output).directory;
        result.analysisRun = timing?.run ?? startAnalysis(commandStartedAt);
        stage('memory-analysis · 提取残留快照');
        await prepareMemoryResidualAnalysis(tq, result, options.residualDir || path.join(directory, 'snapshots'));
        stage('memory-analysis · 打包初版报告材料');
        const { reportPath, dataPath } = await generateMemoryAnalysisArtifacts(result, output, {
          traceQuery: tq,
          frontend,
          lynx,
          timing,
          beforeRender: () => stage('memory-analysis · 生成初版报告'),
          endRender: endStep,
        });
        if (options.outputData) {
          writeMemoryAnalysisData(result, options.outputData, directory);
        }
        console.log(
          'Memory analysis:',
          JSON.stringify(
            {
              valid: result.valid,
              error: result.error,
              reportPath,
              directory,
              dataPath,
              summary: result.summary,
              warnings: result.warnings,
              issues: result.issues,
              pages: result.pages.map((page) => ({
                instanceId: page.instanceId,
                url: page.url,
                selected: page.selected,
                classification: page.classification,
                mtsVmType: page.mtsVmType,
                btsVmType: page.btsVmType,
                btsVmName: page.btsVmName,
                btsSlot: page.btsSlot,
                sharedBts: page.sharedBts,
                mtsPool: page.analysis.mtsPool,
                residualAnalysisId: page.analysis.residualAnalysisId,
              })),
              mtsPoolGrowthEvents: result.mtsPoolGrowthEvents,
              residualAnalyses: result.residualAnalyses,
              snapshots: result.snapshots.map((snapshot) => ({
                vmId: snapshot.vmId,
                index: snapshot.index,
                snapshotId: snapshot.snapshotId,
                captureTsMs: snapshot.captureTsMs,
              })),
              sharedBtsVmAnalyses: result.sharedBtsVmAnalyses.map((analysis) => ({
                vmId: analysis.vmId,
                instanceIds: analysis.instanceIds,
                createdAfterTraceStart: analysis.createdAfterTraceStart,
                destroyed: analysis.destroyed,
                endRssBytes: analysis.endRssBytes,
                notDestroyedIssue: analysis.notDestroyedIssue,
                gcAccumulateTrend: analysis.gcAccumulateTrend,
              })),
            },
            null,
            2,
          ),
        );
      }),
    );

  program
    .command('memory-report')
    .description('Import finalized residual findings and rerender a memory report offline')
    .requiredOption('--data <path>', 'Full memory-analysis JSON')
    .option('--residual-results <path>', 'Versioned per-page analyzer result manifest')
    .option('--analysis-model <name>', 'Exact runtime model completing this analysis; not the offline rendering model')
    .requiredOption('-o, --output <path>', 'Report directory (or explicit HTML entry path)')
    .option(
      '-p, --path <path>',
      'Source Trace: local path, download URL or online viewer URL; verified against the bundled Trace when present',
    )
    .option('--output-data <path>', 'Updated full JSON output')
    .action(async (options: CommandOptions) => {
      const result = reportInput!;
      if (result.schemaVersion !== 4) throw new Error('Expected memory analysis schemaVersion 4');
      sourcePreparation = checkSourcePreparation(
        sourcePreparation || result.sourcePreparation,
        'report',
        { frontend, lynx },
        result,
      );
      discardOptedOutSources(result, sourcePreparation);
      result.sourcePreparation = sourcePreparation;
      if (!result.artifacts && options.path) {
        await withTraceQuery(options.path, async (tq) => {
          const [bounds] = await tq.query('SELECT start_ts, end_ts FROM trace_bounds');
          if (
            !bounds ||
            Math.abs(Number(bounds['start_ts']) / 1e6 - result.trace.startTsMs) > 0.0001 ||
            Math.abs(Number(bounds['end_ts']) / 1e6 - result.trace.endTsMs) > 0.0001
          ) {
            throw new Error('Source Trace bounds do not match the legacy analysis.');
          }
        });
      }
      if (options.residualResults) {
        stage('memory-report · 校验并导入实例分析结论');
        const file = path.resolve(options.residualResults);
        applyMemoryResidualResults(result, JSON.parse(fs.readFileSync(file, 'utf8')), path.dirname(file));
      }
      stage('memory-report · 打包快照、源码和实例报告');
      const { reportPath, dataPath, directory } = await generateMemoryAnalysisArtifacts(
        result,
        requireOption(options.output, 'output'),
        {
          tracePath: options.path,
          baseDirectory: path.dirname(path.resolve(options.data!)),
          residualResultsPath: options.residualResults,
          finishRun:
            options.residualResults !== undefined || !result.residualAnalyses.some((r) => r.status === 'pending'),
          analysisModel: options.analysisModel ?? process.env['LYNX_ANALYSIS_MODEL'],
          timing,
          beforeRender: () => stage('memory-report · 生成主报告'),
          endRender: endStep,
          frontend,
          lynx,
        },
      );
      if (options.outputData) {
        writeMemoryAnalysisData(result, options.outputData, directory);
      }
      console.log(JSON.stringify({ directory, reportPath, dataPath, summary: result.summary }, null, 2));
    });

  program
    .command('memory-snapshot')
    .description('Extract a JS heap snapshot embedded in a trace')
    .option('-p, --path <path>', 'Trace file path (can be URL or local file)')
    .option('--snapshot-id <id>', 'Snapshot ID returned by memory-analysis')
    .option('-o, --output <output>', 'Heap snapshot output path')
    .action(
      wrapCommandAction('memory-snapshot', async (options: CommandOptions, tq: TraceQuery) => {
        requireOption(options.path, 'path');
        if (lynx) checkBuildTrace(lynx.projects, await readCapturePlatform(tq));
        const snapshotId = requireOption(options.snapshotId, 'snapshot-id');
        const safeName = snapshotId.replace(/[^a-zA-Z0-9._-]+/g, '_');
        const output = options.output || path.join(os.tmpdir(), 'lynx-memory-snapshots', `${safeName}.heapsnapshot`);
        const result = await extractMemorySnapshot(tq, snapshotId, output);
        console.log('Memory snapshot:', JSON.stringify(result, null, 2));
      }),
    );

  try {
    await program.parseAsync(process.argv);
    endStep();
  } catch (error) {
    endStep('failed');
    throw error;
  }
}

main().catch((error) => {
  console.error('Error:', error);
  process.exit(1);
});
